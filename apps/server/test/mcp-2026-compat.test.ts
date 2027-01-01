import { OPAQUE_ERROR_TEXT, schema } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createNotionWorkspace,
  fixtureId,
  scopeRule,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import { APPROVAL_CARD_RESOURCE, APPROVAL_CARD_URI } from '../src/approval-card.js';
import type { McpToolHandler } from '../src/mcp-extensions.js';
import {
  BASE,
  bindConversation,
  human,
  makeApp,
  mcpAt,
  seedNotion,
  setupAdmin,
  tokensFor,
} from './helpers.js';
import { expectMcpSchema } from './support/mcp-schema.js';

const { approvalRequests, auditLogs, bindTickets, workSessions } = schema;
const MCP_2026 = '2026-07-28';
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER_INFO = { name: 'scopemcp', version: '0.0.0' };
const COMPLETE = {
  resultType: 'complete',
  _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
};
const CACHE = { ttlMs: 0, cacheScope: 'private' };
const CAPABILITIES = { tools: { listChanged: false } };
const DISCOVER_RESULT = {
  ...COMPLETE,
  supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'],
  capabilities: {
    ...CAPABILITIES,
    resources: { listChanged: false },
    extensions: { 'io.modelcontextprotocol/ui': {} },
  },
  ...CACHE,
};
const PROFILE = '/mcp/p/exam-prep';
const ENDPOINTS = ['/mcp', PROFILE] as const;
const NOTION_TOOLS = [
  'scope_status',
  'scope_setup',
  'scope_request_expansion',
  'notion_search',
  'notion_fetch',
  'notion_query_database',
];
const MANAGE_URL = `${BASE}/ui/sessions`;
const [rootA, childA, rootB, childB] = [fixtureId(1), fixtureId(2), fixtureId(3), fixtureId(4)];
const alphaBody = 'Private alpha body';
const betaBody = 'Private beta body';
const opaque = { content: [{ type: 'text', text: OPAQUE_ERROR_TEXT }], isError: true };
const HEADER_MISMATCH = { code: -32020, message: 'Header mismatch' };
const b64 = (value: string) => `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;

type Json = Record<string, unknown>;
type ToolResult = {
  content: { type: string; text: string }[];
  structuredContent?: Json & {
    error?: string;
    setupUrl?: string;
    requestId?: string;
    status?: string;
  };
  isError: boolean;
};
/** How a request declares its protocol version. */
type Mode = 'meta' | 'header' | 'none' | 'legacy';
type SendOptions = { path?: string; headers?: Record<string, string>; id?: unknown };

let app: ReturnType<typeof makeApp>;
let mock: Awaited<ReturnType<typeof startMockNotionUpstream>>;
let workspace: ReturnType<typeof createNotionWorkspace>;
let admin: Awaited<ReturnType<typeof setupAdmin>>;

beforeEach(async () => {
  workspace = createNotionWorkspace([
    { id: rootA, type: 'page', title: 'Root alpha' },
    { id: childA, type: 'page', title: 'Child alpha', parent: rootA, body: alphaBody },
    { id: rootB, type: 'page', title: 'Root beta' },
    { id: childB, type: 'page', title: 'Child beta', parent: rootB, body: betaBody },
  ]);
  mock = await startMockNotionUpstream({ http: false });
  mock.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
  app = makeApp({ notionMcpUrl: mock.mcpUrl, fetch: mock.fetch });
  admin = await setupAdmin(app);
});

afterEach(async () => {
  app.db.$client.close();
  await mock.close();
});

const connectNotion = () => seedNotion(app, mock, Date.now());
const get = (path: string) => app.fetch(path, human(admin, { method: 'GET' }));
const post = (path: string, body?: object) => app.fetch(path, human(admin, { body }));
const ruleBody = (root: string) => ({ adapterId: 'notion', rules: [scopeRule(root, true)] });

async function bearer(path = '/mcp') {
  const { tokens, client } = await tokensFor(app.fetch, admin, BASE + path);
  return { token: tokens.access_token, clientId: client.clientId };
}

async function createProfile(root: string) {
  const response = await post('/api/profiles', { slug: 'exam-prep', ...ruleBody(root) });
  expect(response.status).toBe(201);
  return (await response.json()) as { id: string };
}

async function createSigned(root: string) {
  const response = await post('/api/signed-sessions', ruleBody(root));
  expect(response.status).toBe(201);
  return (await response.json()) as { id: string; sessionToken: string };
}

function externalKey(id: string) {
  return app.db.select().from(workSessions).where(eq(workSessions.id, id)).get()?.externalKey;
}

async function send(
  token: string,
  method: string,
  params: Json | undefined,
  { path = '/mcp', headers, id = 1 }: SendOptions = {},
) {
  const body = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
  const response = await mcpAt(app.fetch, path, token, body, headers);
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    // biome-ignore lint/suspicious/noExplicitAny: test assertions inspect arbitrary JSON.
    body: (text ? JSON.parse(text) : undefined) as any,
  };
}

/** Applies a protocol version declaration to a request's params and headers. */
function declare(mode: Mode, params: Json = {}, headers: Record<string, string> = {}) {
  const meta = (params._meta ?? {}) as Json;
  switch (mode) {
    case 'meta':
      return { params: { ...params, _meta: { ...meta, [VERSION_KEY]: MCP_2026 } }, headers };
    case 'header':
      return { params, headers: { ...headers, 'MCP-Protocol-Version': MCP_2026 } };
    case 'legacy':
      return { params, headers: { ...headers, 'MCP-Protocol-Version': '2025-06-18' } };
    case 'none':
      return { params, headers };
  }
}

/** Asserts the result envelope for the mode and returns the remaining fields. */
function unwrap(result: Json, mode: Mode): Json {
  if (mode === 'meta' || mode === 'header') {
    const { resultType, _meta, ...rest } = result;
    expect({ resultType, _meta }).toStrictEqual(COMPLETE);
    expect(rest).not.toHaveProperty('ttlMs');
    expect(rest).not.toHaveProperty('cacheScope');
    return rest;
  }
  expect(result).not.toHaveProperty('resultType');
  expect(result).not.toHaveProperty('_meta');
  expect(result).not.toHaveProperty('ttlMs');
  expect(result).not.toHaveProperty('cacheScope');
  return result;
}

type ToolOptions = {
  mode?: Mode;
  path?: string;
  meta?: Json;
  transportId?: string;
  headers?: Record<string, string>;
};

async function tool(token: string, name: string, args: Json = {}, options: ToolOptions = {}) {
  const { mode = 'meta', path = '/mcp', meta, transportId, headers: extra = {} } = options;
  const declared = declare(
    mode,
    { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
    { ...extra, ...(transportId ? { 'Mcp-Session-Id': transportId } : {}) },
  );
  const response = await send(token, 'tools/call', declared.params, {
    path,
    headers: declared.headers,
  });
  expect(response.status).toBe(200);
  expect(response.body).not.toHaveProperty('error');
  expect(response.headers.get('Mcp-Session-Id')).toBeNull();
  return unwrap(response.body.result, mode) as ToolResult;
}

async function list(token: string, mode: Mode, path = '/mcp') {
  const declared = declare(mode);
  const response = await send(token, 'tools/list', mode === 'meta' ? declared.params : undefined, {
    path,
    headers: declared.headers,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('Mcp-Session-Id')).toBeNull();
  return response.body;
}

describe('AC-1 discovery and legacy initialize', () => {
  it('returns a complete 2026-07-28 DiscoverResult and negotiates legacy initialize', async () => {
    for (const path of ENDPOINTS) {
      const { token } = await bearer(path);
      for (const [params, headers] of [
        [undefined, undefined],
        [{}, undefined],
        [
          {
            _meta: {
              [VERSION_KEY]: MCP_2026,
              'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
          undefined,
        ],
        [{ _meta: { [VERSION_KEY]: '2099-12-31' } }, undefined],
        [undefined, { 'MCP-Protocol-Version': MCP_2026 }],
      ] as const) {
        const response = await send(token, 'server/discover', params, { path, headers });
        expect(response.status).toBe(200);
        expect(response.body).toStrictEqual({ jsonrpc: '2.0', id: 1, result: DISCOVER_RESULT });
        expect(response.body.result).not.toHaveProperty('serverInfo');
        expect(response.headers.get('Mcp-Session-Id')).toBeNull();
      }

      for (const [requested, negotiated] of [
        ['2025-11-25', '2025-11-25'],
        ['2025-06-18', '2025-06-18'],
        ['2025-03-26', '2025-03-26'],
        [undefined, '2025-11-25'],
        [MCP_2026, '2025-11-25'],
        ['1999-01-01', '2025-11-25'],
      ] as const) {
        const response = await send(
          token,
          'initialize',
          requested === undefined
            ? {}
            : {
                protocolVersion: requested,
                capabilities: {},
                clientInfo: { name: 'test-client', version: '1.0.0' },
              },
          { path },
        );
        expect(response.status).toBe(200);
        expect(response.body).toStrictEqual({
          jsonrpc: '2.0',
          id: 1,
          result: {
            protocolVersion: negotiated,
            capabilities: CAPABILITIES,
            serverInfo: SERVER_INFO,
          },
        });
        expect(response.headers.get('Mcp-Session-Id')).toMatch(/^[0-9a-f-]{36}$/);
      }
    }
  });
});

describe('AC-2 stateless 2026-07-28 tools', () => {
  it('serves discover, list and call without initialize or Mcp-Session-Id', async () => {
    connectNotion();
    for (const mode of ['meta', 'header'] as const) {
      const { token } = await bearer();
      const discovered = declare(mode);
      const discover = await send(token, 'server/discover', discovered.params, {
        headers: discovered.headers,
      });
      expect(discover.status).toBe(200);
      expect(discover.body.result).toStrictEqual(DISCOVER_RESULT);
      expect(discover.headers.get('Mcp-Session-Id')).toBeNull();
      const listed = await list(token, mode);
      expect(listed.result.resultType).toBe('complete');
      expect(listed.result.tools.map(({ name }: { name: string }) => name)).toEqual([
        ...NOTION_TOOLS.slice(0, 3),
        'scope_setup_status',
        ...NOTION_TOOLS.slice(3),
      ]);
      const status = await tool(
        token,
        'scope_status',
        {},
        {
          mode,
          meta: { 'openai/session': `stateless-${mode}` },
        },
      );
      expect(status.isError).toBe(false);
      expect(status.structuredContent).toMatchObject({
        gateway: { status: 'ok', version: '0.0.0', mcpUrl: `${BASE}/mcp` },
        session: { binding: 'openai_session', status: 'unbound' },
      });

      // A direct call on a fresh bearer, with no discovery first.
      const fresh = await bearer();
      const direct = await tool(
        fresh.token,
        'scope_status',
        {},
        {
          mode,
          meta: { 'openai/session': `direct-${mode}` },
        },
      );
      expect(direct.isError).toBe(false);
      expect(direct.structuredContent).toMatchObject({ auth: { clientId: fresh.clientId } });
    }
  });

  it('adds the approval card and app-only tool to the 2026-07-28 list', async () => {
    const tokens = { '/mcp': (await bearer()).token, [PROFILE]: (await bearer(PROFILE)).token };
    for (const connected of [false, true]) {
      if (connected) connectNotion();
      for (const path of ENDPOINTS) {
        const token = tokens[path];
        const legacy = await list(token, 'none', path);
        expect(Object.keys(legacy.result)).toEqual(['tools']);
        const tools = legacy.result.tools as {
          name: string;
          annotations: unknown;
          inputSchema: { properties: Json; required?: string[] };
        }[];
        expect(tools.map(({ name }) => name)).toEqual(connected ? NOTION_TOOLS : ['scope_status']);
        for (const entry of tools) {
          expect(entry.annotations).toBeTruthy();
          if (path === '/mcp') {
            expect(entry.inputSchema.properties).toHaveProperty('session_token');
            expect(entry.inputSchema.required ?? []).not.toContain('session_token');
          } else {
            expect(entry.inputSchema.properties ?? {}).not.toHaveProperty('session_token');
          }
        }
        expect(await list(token, 'legacy', path)).toStrictEqual(legacy);
        for (const mode of ['meta', 'header'] as const) {
          const modern = await list(token, mode, path);
          expect(modern.result).toMatchObject({ ...CACHE, ...COMPLETE });
          expectMcpSchema('ListToolsResult', modern.result);
          const ui = { resourceUri: APPROVAL_CARD_URI };
          const expected = tools.map((entry) =>
            ['scope_setup', 'scope_request_expansion'].includes(entry.name)
              ? { ...entry, _meta: { ui } }
              : entry,
          );
          if (connected) {
            const statusTool = modern.result.tools[3];
            expect(statusTool).toMatchObject({
              name: 'scope_setup_status',
              annotations: { readOnlyHint: true },
              _meta: { ui: { ...ui, visibility: ['app'] } },
            });
            expect(statusTool.inputSchema.required).toEqual(['ticket']);
            expect(statusTool.inputSchema.properties).toHaveProperty('ticket');
            if (path === '/mcp')
              expect(statusTool.inputSchema.properties).toHaveProperty('session_token');
            else expect(statusTool.inputSchema.properties).not.toHaveProperty('session_token');
            expected.splice(3, 0, statusTool);
          }
          expect(modern.result.tools).toStrictEqual(expected);
        }
        // The same bearer still gets the legacy shape afterwards.
        expect(await list(token, 'none', path)).toStrictEqual(legacy);
      }
    }
  });

  it('decorates every 2026-07-28 tool result and preserves scope isolation', async () => {
    connectNotion();
    const { token } = await bearer();
    const conversation = 'openai-conversation-2026';
    const host = { 'openai/session': conversation };

    // SESSION_REQUIRED keeps the legacy content.
    const required = await tool(token, 'scope_status', {}, { mode: 'meta' });
    expect(required).toStrictEqual({
      content: [{ type: 'text', text: expect.stringMatching(/^SESSION_REQUIRED: /) }],
      structuredContent: { error: 'SESSION_REQUIRED', manageUrl: MANAGE_URL },
      isError: true,
    });
    expect(await tool(token, 'scope_status', {}, { mode: 'none' })).toStrictEqual(required);

    // scope_setup via 2026-07-28, then bind with the issued ticket.
    const setup = await tool(token, 'scope_setup', {}, { mode: 'header', meta: host });
    expect(setup.isError).toBe(false);
    expect(setup.content[0]?.text).toContain(setup.structuredContent?.setupUrl);
    const ticket = new URL(setup.structuredContent?.setupUrl ?? '').searchParams.get('ticket');
    const bound = await app.fetch(
      '/api/bind',
      human(admin, { body: { ticket, ...ruleBody(rootA) } }),
    );
    expect(bound.status).toBe(200);
    const session = app.db
      .select()
      .from(workSessions)
      .all()
      .find((row) => row.externalKey === conversation);
    if (!session) throw new Error('Missing conversation session');

    const status = await tool(token, 'scope_status', {}, { meta: host });
    expect(status.isError).toBe(false);
    expect(status.structuredContent).toMatchObject({
      session: { binding: 'openai_session', status: 'active' },
    });
    expect(JSON.parse(status.content[0]?.text ?? '')).toStrictEqual(status.structuredContent);

    // Allowed and denied fetches keep the legacy content.
    for (const mode of ['meta', 'header'] as const) {
      const allowed = await tool(token, 'notion_fetch', { id: childA }, { mode, meta: host });
      expect(allowed.isError).toBe(false);
      expect(JSON.stringify(allowed)).toContain(alphaBody);
      expect(
        await tool(token, 'notion_fetch', { id: childA }, { mode: 'none', meta: host }),
      ).toStrictEqual(allowed);
      expect(await tool(token, 'notion_fetch', { id: childB }, { mode, meta: host })).toStrictEqual(
        opaque,
      );
    }
    // The legacy result on the same bearer has exactly the legacy keys.
    const legacyFetch = await send(token, 'tools/call', {
      name: 'notion_fetch',
      arguments: { id: childA },
      _meta: host,
    });
    expect(Object.keys(legacyFetch.body.result).sort()).toEqual(['content', 'isError']);

    // Expansion stays pending and grants nothing until a human approves.
    const expansion = await tool(
      token,
      'scope_request_expansion',
      { adapterId: 'notion', selector: scopeRule(rootB, false).selector, reason: 'Need beta' },
      { meta: host },
    );
    expect(expansion).toMatchObject({
      isError: false,
      structuredContent: { status: 'PENDING_USER_APPROVAL' },
    });
    const detail = await get(`/api/approvals/${expansion.structuredContent?.requestId}`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ session: { id: session.id } });
    expect(await tool(token, 'notion_fetch', { id: rootB }, { meta: host })).toStrictEqual(opaque);

    // SESSION_HOPPING_DETECTED from mixing host metadata and a signed session code.
    const signed = await createSigned(rootA);
    const hopping = await tool(
      token,
      'scope_status',
      { session_token: signed.sessionToken },
      { mode: 'header', meta: host },
    );
    expect(hopping).toMatchObject({
      isError: true,
      structuredContent: { error: 'SESSION_HOPPING_DETECTED' },
    });
    expect(hopping.content[0]?.text).toMatch(/^SESSION_HOPPING_DETECTED: /);

    // Profile URL scope (beta) stays isolated from the conversation scope (alpha).
    await createProfile(rootB);
    const profile = await bearer(PROFILE);
    const profileFetch = (id: string, mode: Mode = 'meta') =>
      tool(profile.token, 'notion_fetch', { id }, { mode, path: PROFILE });
    const profileAllowed = await profileFetch(childB);
    expect(profileAllowed.isError).toBe(false);
    expect(JSON.stringify(profileAllowed)).toContain(betaBody);
    expect(JSON.stringify(profileAllowed)).not.toContain(alphaBody);
    expect(await profileFetch(childA, 'header')).toStrictEqual(opaque);
    const profileHopping = await tool(
      profile.token,
      'scope_status',
      { session_token: signed.sessionToken },
      { path: PROFILE },
    );
    expect(profileHopping.structuredContent?.error).toBe('SESSION_HOPPING_DETECTED');

    // Signed session code is stripped before the upstream call.
    const signedFetch = (id: string, mode: Mode) =>
      tool(token, 'notion_fetch', { id, session_token: signed.sessionToken }, { mode });
    for (const mode of ['header', 'meta'] as const) {
      const signedAllowed = await signedFetch(childA, mode);
      expect(signedAllowed.isError).toBe(false);
      expect(JSON.stringify(signedAllowed)).toContain(alphaBody);
      expect(await signedFetch(childB, mode)).toStrictEqual(opaque);
    }
    expect(JSON.stringify(workspace.calls)).not.toContain('session_token');
    expect(JSON.stringify(workspace.calls)).not.toContain(signed.sessionToken);

    // Unknown tools stay ordinary JSON-RPC errors.
    const declared = declare('meta', { name: 'no_such_tool', arguments: {}, _meta: host });
    const unknown = await send(token, 'tools/call', declared.params);
    expect(unknown.status).toBe(200);
    expect(unknown.body).toStrictEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32602, message: 'Unknown tool' },
    });
  });
});

describe('AC-3 mirrored headers', () => {
  it('allows Mcp-Method, Mcp-Name and Mcp-Protocol-Version in CORS preflight', async () => {
    for (const path of ENDPOINTS) {
      const preflight = await app.fetch(path, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://chatgpt.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers':
            'authorization,content-type,mcp-method,mcp-name,mcp-protocol-version',
        },
      });
      expect(preflight.status).toBe(204);
      const allowed = (preflight.headers.get('Access-Control-Allow-Headers') ?? '')
        .toLowerCase()
        .split(',')
        .map((value) => value.trim());
      expect(allowed).toEqual(
        expect.arrayContaining([
          'authorization',
          'content-type',
          'mcp-session-id',
          'mcp-protocol-version',
          'mcp-method',
          'mcp-name',
        ]),
      );
    }
  });

  it('dispatches requests with omitted, partial, exact and Base64-sentinel headers', async () => {
    connectNotion();
    const { token } = await bearer();
    const conversation = 'header-accept-conversation';
    await bindConversation(
      app.fetch,
      token,
      admin,
      conversation,
      scopeRule(rootA, true).selector,
      'openai/session',
    );
    const host = { 'openai/session': conversation };
    for (const [mode, headers] of [
      ['none', {}],
      ['none', { 'Mcp-Method': 'tools/call' }],
      ['none', { 'Mcp-Name': 'notion_fetch' }],
      ['header', { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'notion_fetch' }],
      ['meta', { 'MCP-Protocol-Version': MCP_2026, 'Mcp-Method': 'tools/call' }],
      ['meta', { 'mcp-protocol-version': MCP_2026, 'mcp-name': b64('notion_fetch') }],
      ['legacy', { 'Mcp-Method': 'tools/call', 'Mcp-Name': b64('notion_fetch') }],
    ] as const) {
      const result = await tool(
        token,
        'notion_fetch',
        { id: childA },
        { mode, meta: host, headers },
      );
      expect(result.isError).toBe(false);
      expect(JSON.stringify(result)).toContain(alphaBody);
    }
    // Padded canonical Base64.
    expect(b64('notion_search')).toBe('=?base64?bm90aW9uX3NlYXJjaA==?=');
    const search = await tool(
      token,
      'notion_search',
      { query: 'alpha' },
      {
        mode: 'header',
        meta: host,
        headers: { 'Mcp-Name': b64('notion_search') },
      },
    );
    expect(search.isError).toBe(false);
    // Methods without a name accept matching Mcp-Method.
    for (const method of ['tools/list', 'server/discover', 'ping']) {
      const response = await send(token, method, undefined, { headers: { 'Mcp-Method': method } });
      expect(response.status).toBe(200);
      expect(response.body.result).toBeDefined();
    }
  });

  it('rejects contradictory or malformed headers with -32020 on both endpoints', async () => {
    connectNotion();
    const tokens = { '/mcp': (await bearer()).token, [PROFILE]: (await bearer(PROFILE)).token };
    const cases: [string, Record<string, string>, Json?, string?][] = [
      [
        '2026 header vs legacy metadata',
        { 'MCP-Protocol-Version': MCP_2026 },
        { [VERSION_KEY]: '2025-11-25' },
      ],
      [
        'legacy header vs 2026 metadata',
        { 'MCP-Protocol-Version': '2025-06-18' },
        { [VERSION_KEY]: MCP_2026 },
      ],
      [
        'non-string version metadata',
        { 'MCP-Protocol-Version': MCP_2026 },
        { [VERSION_KEY]: 20260728 },
      ],
      ['method case', { 'Mcp-Method': 'Tools/Call' }],
      ['method other', { 'Mcp-Method': 'tools/list' }],
      ['name case', { 'Mcp-Name': 'Notion_Fetch' }],
      ['name other', { 'Mcp-Name': 'notion_search' }],
      ['empty name', { 'Mcp-Name': '' }],
      ['encoded case', { 'Mcp-Name': b64('Notion_Fetch') }],
      ['encoded other', { 'Mcp-Name': b64('scope_status') }],
      ['truncated wrapper', { 'Mcp-Name': '=?base64?bm90aW9uX2ZldGNo' }],
      ['truncated terminator', { 'Mcp-Name': '=?base64?bm90aW9uX2ZldGNo?' }],
      ['empty payload', { 'Mcp-Name': '=?base64??=' }],
      ['invalid character', { 'Mcp-Name': '=?base64?bm90aW9uX2ZldGNo*?=' }],
      ['url-safe alphabet', { 'Mcp-Name': '=?base64?bm90aW9uX2ZldGNo-_==?=' }],
      ['truncated payload', { 'Mcp-Name': '=?base64?bm90aW9uX2ZldGN?=' }],
      ['excess padding', { 'Mcp-Name': '=?base64?bm90aW9uX2ZldGNo==?=' }],
      ['upper-case sentinel', { 'Mcp-Name': '=?BASE64?bm90aW9uX2ZldGNo?=' }],
      [
        'non-canonical bits',
        { 'Mcp-Name': '=?base64?bm90aW9uX3NlYXJjaB==?=' },
        undefined,
        'notion_search',
      ],
      ['invalid UTF-8', { 'Mcp-Name': '=?base64?/w==?=' }, undefined, '\uFFFD'],
      [
        'all three, one wrong',
        {
          'MCP-Protocol-Version': MCP_2026,
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'notion_Fetch',
        },
      ],
    ];
    expect(Buffer.from('bm90aW9uX3NlYXJjaB==', 'base64').toString()).toBe('notion_search');
    for (const path of ENDPOINTS) {
      for (const [label, headers, versionMeta, name = 'notion_fetch'] of cases) {
        const meta = {
          ...(path === '/mcp' ? { 'openai/session': 'mismatch-conversation' } : {}),
          ...versionMeta,
        };
        const response = await send(
          tokens[path],
          'tools/call',
          { name, arguments: { id: childA }, _meta: meta },
          { path, headers, id: 'req-7' },
        );
        expect(response.status, label).toBe(400);
        expect(response.body, label).toStrictEqual({
          jsonrpc: '2.0',
          id: 'req-7',
          error: HEADER_MISMATCH,
        });
      }

      // Mcp-Name contradicts a body without a name.
      const named = await send(tokens[path], 'tools/list', undefined, {
        path,
        headers: { 'Mcp-Name': 'notion_fetch' },
      });
      expect(named.status).toBe(400);
      expect(named.body.error).toStrictEqual(HEADER_MISMATCH);

      // Initialize issues no transport ID when rejected.
      const initialize = await send(
        tokens[path],
        'initialize',
        { protocolVersion: '2025-06-18' },
        {
          path,
          headers: { 'Mcp-Method': 'Initialize' },
        },
      );
      expect(initialize.status).toBe(400);
      expect(initialize.body).toStrictEqual({ jsonrpc: '2.0', id: 1, error: HEADER_MISMATCH });
      expect(initialize.headers.get('Mcp-Session-Id')).toBeNull();

      // An invalid JSON-RPC ID is not echoed.
      const invalidId = await send(tokens[path], 'tools/list', undefined, {
        path,
        headers: { 'Mcp-Method': 'tools/call' },
        id: { bad: true },
      });
      expect(invalidId.status).toBe(400);
      expect(invalidId.body).toStrictEqual({ jsonrpc: '2.0', id: null, error: HEADER_MISMATCH });

      // Notifications are checked too.
      const notification = await mcpAt(
        app.fetch,
        path,
        tokens[path],
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { 'Mcp-Method': 'notifications/Initialized' },
      );
      expect(notification.status).toBe(400);
      expect(await notification.json()).toStrictEqual({
        jsonrpc: '2.0',
        id: null,
        error: HEADER_MISMATCH,
      });
    }
    expect(mock.counts.toolCalls).toBe(0);
    expect(await app.db.$count(auditLogs)).toBe(0);
  });

  it('rejects mismatches before claiming, recording, approving, ticketing or calling upstream', async () => {
    connectNotion();
    const first = await bearer();
    const second = await bearer();
    const bound = 'header-bound-conversation';
    const unbound = 'header-unbound-conversation';
    await bindConversation(
      app.fetch,
      first.token,
      admin,
      bound,
      scopeRule(rootA, true).selector,
      'openai/session',
    );
    const unclaimed = await createSigned(rootA);
    const spare = await createSigned(rootB);
    await createProfile(rootB);
    const profile = await bearer(PROFILE);
    const transportId = 'rejected-transport-id';
    const expansionArgs = {
      adapterId: 'notion',
      selector: scopeRule(rootB, false).selector,
      reason: 'Need the beta root',
    };
    const targets: {
      label: string;
      token: string;
      name: string;
      args: Json;
      meta?: Json;
      path?: string;
      transportId?: string;
    }[] = [
      {
        label: 'bound fetch',
        token: first.token,
        name: 'notion_fetch',
        args: { id: childA },
        meta: { 'openai/session': bound },
      },
      {
        label: 'host setup',
        token: first.token,
        name: 'scope_setup',
        args: {},
        meta: { 'openai/session': unbound },
      },
      {
        label: 'expansion',
        token: first.token,
        name: 'scope_request_expansion',
        args: expansionArgs,
        meta: { 'openai/session': bound },
      },
      {
        label: 'unclaimed signed',
        token: first.token,
        name: 'notion_fetch',
        args: { id: childA, session_token: unclaimed.sessionToken },
        transportId,
      },
      {
        label: 'unclaimed signed status',
        token: first.token,
        name: 'scope_status',
        args: { session_token: unclaimed.sessionToken },
        transportId,
      },
      {
        label: 'profile fetch',
        token: profile.token,
        name: 'notion_fetch',
        args: { id: childB },
        path: PROFILE,
      },
    ];
    const mismatches = (name: string): [Record<string, string>, Json?][] => [
      [{ 'Mcp-Method': 'Tools/Call' }],
      [{ 'Mcp-Name': name.toUpperCase() }],
      [{ 'Mcp-Name': b64(`${name}_other`) }],
      [{ 'Mcp-Name': `=?base64?${Buffer.from(name).toString('base64')}` }],
      [{ 'Mcp-Name': '=?base64?%%%%?=' }],
      [{ 'MCP-Protocol-Version': MCP_2026, 'Mcp-Name': name }, { [VERSION_KEY]: '2025-06-18' }],
    ];

    const snapshot = async () => ({
      sessions: app.db
        .select({ id: workSessions.id, key: workSessions.externalKey, status: workSessions.status })
        .from(workSessions)
        .orderBy(workSessions.id)
        .all(),
      tickets: await app.db.$count(bindTickets),
      approvals: app.db.select().from(approvalRequests).all(),
      audit: app.db.select().from(auditLogs).orderBy(auditLogs.id).all(),
      upstream: mock.counts.toolCalls,
      calls: workspace.calls.length,
    });
    const before = await snapshot();
    expect(externalKey(unclaimed.id)).toBe(unclaimed.id);
    for (const target of targets) {
      for (const [headers, versionMeta] of mismatches(target.name)) {
        const response = await send(
          target.token,
          'tools/call',
          {
            name: target.name,
            arguments: target.args,
            ...(target.meta || versionMeta ? { _meta: { ...target.meta, ...versionMeta } } : {}),
          },
          {
            path: target.path,
            headers: {
              ...headers,
              ...(target.transportId ? { 'Mcp-Session-Id': target.transportId } : {}),
            },
          },
        );
        expect(response.status, target.label).toBe(400);
        expect(response.body, target.label).toStrictEqual({
          jsonrpc: '2.0',
          id: 1,
          error: HEADER_MISMATCH,
        });
      }
    }
    expect(await snapshot()).toStrictEqual(before);
    expect(before.audit.some(({ reasonCode }) => reasonCode === 'EXPANSION_REQUESTED')).toBe(false);
    expect(before.approvals).toEqual([]);

    // The rejected transport ID was not recorded: the same OAuth client may use another
    // signed session on it.
    const reused = await tool(
      first.token,
      'scope_status',
      { session_token: spare.sessionToken },
      {
        transportId,
      },
    );
    expect(reused.isError).toBe(false);
    // The unclaimed signed session was not claimed by the first client.
    expect(externalKey(unclaimed.id)).toBe(unclaimed.id);
    const claimed = await tool(second.token, 'notion_fetch', {
      id: childA,
      session_token: unclaimed.sessionToken,
    });
    expect(claimed.isError).toBe(false);
    expect(externalKey(unclaimed.id)).toBe(`${unclaimed.id}:${second.clientId}`);

    // Controls: the same inputs were otherwise eligible.
    const expansion = await tool(first.token, 'scope_request_expansion', expansionArgs, {
      meta: { 'openai/session': bound },
      headers: { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'scope_request_expansion' },
    });
    expect(expansion.structuredContent?.status).toBe('PENDING_USER_APPROVAL');
    expect(await app.db.$count(approvalRequests)).toBe(1);
    const setup = await tool(
      first.token,
      'scope_setup',
      {},
      {
        meta: { 'openai/session': unbound },
      },
    );
    expect(setup.structuredContent?.setupUrl).toBeTruthy();
    expect(await app.db.$count(bindTickets)).toBe(before.tickets + 1);
    const fetched = await tool(
      first.token,
      'notion_fetch',
      { id: childA },
      {
        meta: { 'openai/session': bound },
      },
    );
    expect(JSON.stringify(fetched)).toContain(alphaBody);
    expect(mock.counts.toolCalls).toBeGreaterThan(before.upstream);
    expect(
      app.db
        .select()
        .from(auditLogs)
        .all()
        .some(({ reasonCode }) => reasonCode === 'EXPANSION_REQUESTED'),
    ).toBe(true);
  });
});

describe('registered MCP extensions', () => {
  const card = {
    uri: 'ui://scopemcp/test-card.html',
    name: 'test-card',
    title: 'Test card',
    description: 'A test approval card',
    html: '<!doctype html><p>card</p>',
    _meta: { ui: { prefersBorder: true } },
  };
  const mimeType = 'text/html;profile=mcp-app';
  const appMeta = { ui: { resourceUri: card.uri, visibility: ['app'] } };
  const calls: string[] = [];
  const completed = { content: [{ type: 'text', text: 'Done' }], isError: false };

  function registered(name: string, meta?: Json): McpToolHandler {
    return {
      tool: {
        name,
        description: 'Test registered tool',
        inputSchema: { type: 'object', properties: {} },
        ...(meta && { _meta: meta }),
      },
      call() {
        calls.push(name);
        return completed;
      },
    };
  }

  beforeEach(async () => {
    app.db.$client.close();
    calls.length = 0;
    const now = Date.now();
    app = makeApp({
      clock: () => now,
      notionMcpUrl: mock.mcpUrl,
      fetch: mock.fetch,
      uiResources: [card],
      mcpTools: [registered('ui_app_tool', appMeta), registered('ui_model_tool')],
    });
    admin = await setupAdmin(app);
  });

  describe('AC-3 UI resources', () => {
    it('discovers, lists and reads registered UI on either endpoint with a bearer alone', async () => {
      for (const path of ENDPOINTS) {
        const { token } = await bearer(path);
        const discovery = await send(token, 'server/discover', declare('meta').params, { path });
        expect(discovery.body.result).toStrictEqual({
          ...DISCOVER_RESULT,
          capabilities: {
            ...CAPABILITIES,
            resources: { listChanged: false },
            extensions: { 'io.modelcontextprotocol/ui': {} },
          },
        });
        expectMcpSchema('DiscoverResult', discovery.body.result);

        for (const mode of ['meta', 'header'] as const) {
          const version = declare(mode);
          const listed = await send(token, 'resources/list', version.params, {
            path,
            headers: version.headers,
          });
          expect(listed.status).toBe(200);
          expect(listed.body.result).toStrictEqual({
            resources: [
              {
                uri: APPROVAL_CARD_URI,
                name: APPROVAL_CARD_RESOURCE.name,
                title: APPROVAL_CARD_RESOURCE.title,
                description: APPROVAL_CARD_RESOURCE.description,
                _meta: APPROVAL_CARD_RESOURCE._meta,
                mimeType,
              },
              {
                uri: card.uri,
                name: card.name,
                title: card.title,
                description: card.description,
                _meta: card._meta,
                mimeType,
              },
            ],
            ...CACHE,
            ...COMPLETE,
          });
          expectMcpSchema('ListResourcesResult', listed.body.result);

          const reading = declare(mode, { uri: card.uri });
          const read = await send(token, 'resources/read', reading.params, {
            path,
            headers: reading.headers,
          });
          expect(read.status).toBe(200);
          expect(read.body.result).toStrictEqual({
            contents: [{ uri: card.uri, mimeType, text: card.html, _meta: card._meta }],
            ...CACHE,
            ...COMPLETE,
          });
          expectMcpSchema('ReadResourceResult', read.body.result);
        }
        const unknown = await send(
          token,
          'resources/read',
          declare('meta', { uri: 'ui://unknown/private' }).params,
          { path },
        );
        expect(unknown.body).toStrictEqual({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32002, message: 'Resource not found' },
        });
        expectMcpSchema('JSONRPCErrorResponse', unknown.body);
        const missing = await send(token, 'resources/read', declare('meta').params, { path });
        expect(missing.body.error).toStrictEqual({ code: -32602, message: 'Invalid params' });
        for (const method of ['resources/list', 'resources/read']) {
          const legacy = await send(token, method, { uri: card.uri }, { path });
          expect(legacy.body.error).toStrictEqual({ code: -32601, message: 'Method not found' });
        }
      }
    });

    it('preserves legacy initialize, tools/list and tools/call envelopes', async () => {
      connectNotion();
      const { token } = await bearer();
      const init = await send(token, 'initialize', { protocolVersion: '2025-06-18' });
      expect(init.body).toStrictEqual({
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: CAPABILITIES,
          serverInfo: SERVER_INFO,
        },
      });
      const listed = await list(token, 'legacy');
      expect(Object.keys(listed.result)).toStrictEqual(['tools']);
      await bindConversation(
        app.fetch,
        token,
        admin,
        'legacy-extension',
        scopeRule(rootA).selector,
      );
      const result = await tool(
        token,
        'ui_app_tool',
        {},
        {
          mode: 'legacy',
          meta: { 'com.anthropic/session': 'legacy-extension' },
        },
      );
      expect(result).toStrictEqual(completed);
    });
  });

  describe('AC-4 app tool metadata', () => {
    it('passes _meta through to 2026 and legacy clients', async () => {
      const { token } = await bearer();
      for (const mode of ['legacy', 'meta'] as const) {
        const { result } = await list(token, mode);
        const appTool = result.tools.find(({ name }: { name: string }) => name === 'ui_app_tool');
        const modelTool = result.tools.find(
          ({ name }: { name: string }) => name === 'ui_model_tool',
        );
        expect(appTool?._meta).toStrictEqual(appMeta);
        expect(modelTool).not.toHaveProperty('_meta');
        if (mode === 'meta') expectMcpSchema('ListToolsResult', result);
      }
    });

    it('requires identical server authentication and authorization for both tools', async () => {
      connectNotion();
      await createProfile(rootA);
      const { token } = await bearer();
      const profile = await bearer(PROFILE);
      const signed = await createSigned(rootA);
      const bound = 'bound-ui-tool';
      await bindConversation(app.fetch, token, admin, bound, scopeRule(rootA).selector);
      const relevantAudit = () =>
        app.db
          .select()
          .from(auditLogs)
          .all()
          .filter(({ tool }) => tool === 'ui_app_tool' || tool === 'ui_model_tool');
      const names = ['ui_app_tool', 'ui_model_tool'] as const;

      for (const name of names) {
        const payload = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } };
        const noBearer = await app.fetch('/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        expect(noBearer.status).toBe(401);
        const wrongResource = await send(profile.token, 'tools/call', { name });
        expect(wrongResource.status).toBe(401);
        expect(wrongResource.body).toStrictEqual(await noBearer.json());
      }
      expect(relevantAudit()).toStrictEqual([]);
      expect(calls).toStrictEqual([]);

      const cases: { failure: string; args?: Json; options?: ToolOptions; bearer?: string }[] = [
        { failure: 'SESSION_REQUIRED' },
        { failure: 'INVALID_SESSION_TOKEN', args: { session_token: 'bad' } },
        {
          failure: 'SESSION_HOPPING_DETECTED',
          args: { session_token: signed.sessionToken },
          options: { path: PROFILE },
          bearer: profile.token,
        },
        {
          failure: 'SCOPE_NOT_CONFIGURED',
          options: { meta: { 'com.anthropic/session': 'unbound-ui-tool' } },
        },
      ];
      for (const { failure, args, options, bearer: accessToken = token } of cases) {
        const before = relevantAudit().length;
        const results = await Promise.all(
          names.map((name) => tool(accessToken, name, args, options)),
        );
        for (const result of results) {
          expect(result.isError).toBe(true);
          expect(result.structuredContent?.error).toBe(failure);
        }
        if (failure === 'SCOPE_NOT_CONFIGURED') {
          // Each denial creates its own ticket. Normalize only that generated value.
          const normalizeTicket = (result: ToolResult) => {
            const setupUrl = result.structuredContent?.setupUrl;
            expect(setupUrl).toBeTruthy();
            expect(new URL(setupUrl ?? '').searchParams.get('ticket')).toBeTruthy();
            return JSON.stringify(result).replaceAll(setupUrl ?? '', '<ticket URL>');
          };
          const [appTool, modelTool] = results.map(normalizeTicket);
          expect(appTool).toStrictEqual(modelTool);
        } else {
          expect(results[0]).toStrictEqual(results[1]);
        }
        const rows = relevantAudit().slice(before);
        expect(rows.map(({ tool }) => tool).sort()).toStrictEqual([...names]);
        const fields = rows.map(
          ({ adapterId, action, decision, reasonCode, sessionId, userId, targetId }) => ({
            adapterId,
            action,
            decision,
            reasonCode,
            sessionId,
            userId,
            targetId,
          }),
        );
        expect(fields[0]).toStrictEqual(fields[1]);
        expect(fields[0]).toMatchObject({
          adapterId: 'gateway',
          action: 'admin',
          decision: 'DENY',
          reasonCode: failure,
        });
        expect(calls).toStrictEqual([]);
      }

      for (const name of names) {
        expect(
          await tool(token, name, {}, { meta: { 'com.anthropic/session': bound } }),
        ).toStrictEqual(completed);
      }
      expect(calls).toStrictEqual([...names]);
      const allowed = relevantAudit().filter(({ decision }) => decision === 'ALLOW');
      expect(allowed.map(({ tool, reasonCode }) => ({ tool, reasonCode }))).toStrictEqual(
        names.map((tool) => ({ tool, reasonCode: 'OK' })),
      );
    });
  });
});
