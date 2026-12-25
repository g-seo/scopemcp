import { schema } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createNotionWorkspace,
  fixtureId,
  scopeRule,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import { sha256Hex } from '../src/security.js';
import {
  approve,
  authorizeQuery,
  bindConversation,
  conversationCall,
  expectNotionToolAnnotations,
  type Fetcher,
  form,
  makeApp,
  mcp,
  pkce,
  registerClient,
  seedNotion,
  setupAdmin,
  TOOLS_LIST,
  type Tokens,
} from './helpers.js';

const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const SESSION_META_KEY = 'openai/session';
const METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const;
type AuthMethod = (typeof METHODS)[number];
type Client = Awaited<ReturnType<typeof registerClient>>;
type Admin = Awaited<ReturnType<typeof setupAdmin>>;

function registerChatGpt(fetch: Fetcher, method: AuthMethod) {
  return registerClient(fetch, CHATGPT_REDIRECT, {
    token_endpoint_auth_method: method,
    client_name: 'ChatGPT',
  });
}

function basic(client: Client, secret = client.clientSecret ?? '') {
  const value = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(secret)}`;
  return `Basic ${Buffer.from(value).toString('base64')}`;
}

function token(
  fetch: Fetcher,
  client: Client,
  grant: Record<string, string>,
  mode: AuthMethod,
  secret = client.clientSecret ?? '',
) {
  const params = new URLSearchParams({ client_id: client.clientId, ...grant });
  const headers = new Headers();
  if (mode === 'client_secret_post') params.set('client_secret', secret);
  if (mode === 'client_secret_basic') {
    params.delete('client_id');
    headers.set('Authorization', basic(client, secret));
  }
  return fetch('/token', form(params, headers));
}

async function codeGrant(fetch: Fetcher, admin: Admin, client: Client) {
  const keys = pkce();
  const params = authorizeQuery(client, keys);
  const consent = await fetch(`/authorize?${params}`, { headers: { Cookie: admin.cookie } });
  expect(consent.status).toBe(200);
  return {
    grant_type: 'authorization_code',
    redirect_uri: client.redirectUri,
    code: await approve(fetch, admin, params),
    code_verifier: keys.verifier,
  };
}

describe('ChatGPT OAuth client authentication', () => {
  let app: ReturnType<typeof makeApp>;
  let admin: Admin;

  beforeEach(async () => {
    app = makeApp();
    admin = await setupAdmin(app.fetch);
  });

  afterEach(() => app.db.$client.close());

  it.each(METHODS)('discovers, registers, authorizes and refreshes with %s', async (method) => {
    const discovery = await app.fetch('/.well-known/oauth-authorization-server');
    expect(discovery.status).toBe(200);
    expect(await discovery.json()).toMatchObject({
      token_endpoint_auth_methods_supported: METHODS,
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    });

    const client = await registerChatGpt(async (path, init) => {
      const response = await app.fetch(path, init);
      expect(response.status).toBe(201);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      const body = await response.clone().json();
      expect(body).toMatchObject({ token_endpoint_auth_method: method });
      if (method === 'none') {
        expect(body).not.toHaveProperty('client_secret');
        expect(body).not.toHaveProperty('client_secret_expires_at');
      } else {
        expect(body).toMatchObject({
          client_secret: expect.stringMatching(/^smcp_cs_.+/),
          client_secret_expires_at: 0,
        });
      }
      return response;
    }, method);
    const rows = app.db.select().from(schema.oauthClients).all();
    expect(rows).toMatchObject([
      {
        clientId: client.clientId,
        authMethod: method,
        clientSecretHash: client.clientSecret ? sha256Hex(client.clientSecret) : null,
      },
    ]);
    if (client.clientSecret) expect(JSON.stringify(rows)).not.toContain(client.clientSecret);

    const grant = await codeGrant(app.fetch, admin, client);
    const exchange = await token(app.fetch, client, grant, method);
    expect(exchange.status).toBe(200);
    const tokens = (await exchange.json()) as Tokens;
    expect((await mcp(app.fetch, tokens.access_token, TOOLS_LIST)).status).toBe(200);
    const refresh = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token };
    if (method !== 'none') {
      const rejected = await token(app.fetch, client, refresh, method, 'wrong-secret');
      expect(rejected.status).toBe(401);
      expect(await rejected.json()).toEqual({ error: 'invalid_client' });
    }
    expect((await token(app.fetch, client, refresh, method)).status).toBe(200);
  });

  it.each(['client_secret_post', 'client_secret_basic'] as const)(
    'rejects invalid authentication before consuming a code for %s',
    async (method) => {
      const client = await registerChatGpt(app.fetch, method);
      const correctBasic = basic(client);
      const cases = [
        { name: 'missing secret' },
        ...(method === 'client_secret_post'
          ? [
              { name: 'wrong post secret', params: { client_secret: 'wrong-secret' } },
              { name: 'unexpected Basic', authorization: correctBasic },
            ]
          : [
              { name: 'unexpected post secret', params: { client_secret: client.clientSecret } },
              { name: 'wrong Basic secret', authorization: basic(client, 'wrong-secret') },
              { name: 'malformed Basic', authorization: 'Basic !!!' },
              {
                name: 'malformed form encoding',
                authorization: `Basic ${Buffer.from('invalid%:secret').toString('base64')}`,
              },
              {
                name: 'no separator',
                authorization: `Basic ${Buffer.from(client.clientId).toString('base64')}`,
              },
            ]),
        {
          name: 'dual credentials',
          authorization: correctBasic,
          params: { client_secret: client.clientSecret },
          status: 400,
        },
        {
          name: 'conflicting IDs',
          authorization: correctBasic,
          params: { client_id: 'wrong-client' },
          status: 400,
        },
      ];
      for (const { name, authorization, params, status = 401 } of cases) {
        const grant = await codeGrant(app.fetch, admin, client);
        const body = new URLSearchParams({ ...grant, client_id: client.clientId });
        for (const [key, value] of Object.entries(params ?? {})) {
          if (value !== undefined) body.set(key, value);
        }
        const rejected = await app.fetch(
          '/token',
          form(body, authorization ? { Authorization: authorization } : undefined),
        );
        expect(rejected.status, name).toBe(status);
        expect(await rejected.json(), name).toEqual({
          error: status === 400 ? 'invalid_request' : 'invalid_client',
        });
        if (authorization)
          expect(rejected.headers.get('WWW-Authenticate'), name).toMatch(/^Basic /);
        expect((await token(app.fetch, client, grant, method)).status, name).toBe(200);
      }
    },
  );

  it.each(['client_secret_post', 'client_secret_basic'] as const)(
    'requires PKCE S256 with %s',
    async (method) => {
      const client = await registerChatGpt(app.fetch, method);
      const headers = { Cookie: admin.cookie };
      const missingChallenge = authorizeQuery(client, pkce());
      missingChallenge.delete('code_challenge');
      const plainChallenge = authorizeQuery(client, pkce(), { code_challenge_method: 'plain' });
      for (const params of [missingChallenge, plainChallenge]) {
        const consent = await app.fetch(`/authorize?${params}`, { headers });
        expect(consent.status).toBe(400);
        await expect(consent.json()).resolves.toMatchObject({ error: 'invalid_request' });
        params.set('csrf_token', admin.csrfToken);
        params.set('action', 'approve');
        expect((await app.fetch('/authorize/approve', form(params, headers))).status).toBe(400);
      }

      const { code_verifier: verifier, ...grant } = await codeGrant(app.fetch, admin, client);
      const otherGrant = await codeGrant(app.fetch, admin, client);
      for (const request of [grant, { ...otherGrant, code_verifier: verifier }]) {
        const response = await token(app.fetch, client, request, method);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'invalid_grant' });
      }
    },
  );
});

it('isolates ChatGPT conversation scopes and denies ambiguous calls before side effects', async () => {
  const rootA = fixtureId(1);
  const childA = fixtureId(2);
  const rootB = fixtureId(3);
  const childB = fixtureId(4);
  const rootC = fixtureId(5);
  const query = 'private-search-canary';
  const workspace = createNotionWorkspace([
    { id: rootA, type: 'page', title: 'Alpha root' },
    {
      id: childA,
      type: 'page',
      title: 'Alpha child',
      parent: rootA,
      body: 'Private alpha body',
      highlight: `${query} Private alpha snippet`,
    },
    { id: rootB, type: 'page', title: 'Beta root' },
    {
      id: childB,
      type: 'page',
      title: 'Beta child',
      parent: rootB,
      body: 'Private beta body',
      highlight: `${query} Private beta snippet`,
    },
    { id: rootC, type: 'page', title: 'Expansion root' },
  ]);
  const c1 = 'chatgpt-conv-alpha-canary';
  const c2 = 'chatgpt-conv-beta-canary';
  const now = Date.now();
  const mock = await startMockNotionUpstream({ http: false });
  mock.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
  const app = makeApp({ clock: () => now, notionMcpUrl: mock.mcpUrl, fetch: mock.fetch });
  try {
    const admin = await setupAdmin(app.fetch);
    seedNotion(app, mock, now);
    const mode = 'client_secret_post';
    const client = await registerChatGpt(app.fetch, mode);
    const exchange = await token(
      app.fetch,
      client,
      await codeGrant(app.fetch, admin, client),
      mode,
    );
    expect(exchange.status).toBe(200);
    const { access_token: accessToken } = (await exchange.json()) as Tokens;
    await expectNotionToolAnnotations(app.fetch, accessToken);

    const call = (conversation: string, tool: string, args?: object) =>
      conversationCall(app.fetch, accessToken, conversation, tool, args, SESSION_META_KEY);
    const cases = [
      {
        conversation: c1,
        root: rootA,
        otherRoot: rootB,
        child: childA,
        otherChild: childB,
        marker: 'alpha',
        otherMarker: 'beta',
      },
      {
        conversation: c2,
        root: rootB,
        otherRoot: rootA,
        child: childB,
        otherChild: childA,
        marker: 'beta',
        otherMarker: 'alpha',
      },
    ];
    await Promise.all(
      cases.map(({ conversation, root }) =>
        bindConversation(
          app.fetch,
          accessToken,
          admin,
          conversation,
          scopeRule(root, true).selector,
          SESSION_META_KEY,
        ),
      ),
    );
    const sessions = app.db.select().from(schema.workSessions).all();
    expect(sessions).toHaveLength(2);
    workspace.searchLeaks.push(childA, childB);
    for (const { conversation, root, otherRoot, child, otherChild, marker, otherMarker } of cases) {
      expect(sessions.find((row) => row.externalKey === conversation)).toMatchObject({
        bindingKind: 'openai_session',
        label: 'ChatGPT conversation',
      });
      const status = await call(conversation, 'scope_status');
      expect(status.result.isError).toBe(false);
      expect(status.result.structuredContent).toMatchObject({
        session: {
          binding: 'openai_session',
          label: 'ChatGPT conversation',
          rules: [{ selector: scopeRule(root, true).selector }],
        },
      });
      for (const canary of [c1, c2, otherRoot]) expect(status.text).not.toContain(canary);
      const allowed = await call(conversation, 'notion_fetch', { id: child });
      expect(allowed.result.isError).toBe(false);
      expect(allowed.text).toContain(`Private ${marker} body`);
      const denied = await call(conversation, 'notion_fetch', { id: otherChild });
      expect(denied.result).toEqual({
        content: [{ type: 'text', text: 'ACCESS_DENIED_OR_NOT_FOUND' }],
        isError: true,
      });
      const search = await call(conversation, 'notion_search', { query });
      expect(search.result.isError).toBe(false);
      expect(search.text).toContain(`Private ${marker} snippet`);
      expect(search.text).not.toContain(`Private ${otherMarker} snippet`);
    }

    const expansionArgs = {
      adapterId: 'notion',
      selector: scopeRule(rootC, false).selector,
      reason: 'Read the expansion root',
    };
    const expansion = await call(c1, 'scope_request_expansion', expansionArgs);
    expect(expansion.result.structuredContent).toMatchObject({ status: 'PENDING_USER_APPROVAL' });
    expect(app.db.select().from(schema.approvalRequests).all()).toMatchObject([
      {
        id: expansion.result.structuredContent?.requestId,
        sessionId: sessions.find((row) => row.externalKey === c1)?.id,
      },
    ]);

    const upstreamCalls = mock.counts.toolCalls;
    const tickets = await app.db.$count(schema.bindTickets);
    const approvals = await app.db.$count(schema.approvalRequests);
    const tools = [
      'scope_status',
      'scope_setup',
      'notion_fetch',
      'notion_search',
      'scope_request_expansion',
    ];
    for (const name of tools) {
      const response = await mcp(app.fetch, accessToken, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: { id: childA, query, ...expansionArgs },
          _meta: { 'com.anthropic/session': c1, [SESSION_META_KEY]: c1 },
        },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        result: { isError: true, structuredContent: { error: 'AMBIGUOUS_SESSION_META' } },
      });
    }
    expect(mock.counts.toolCalls).toBe(upstreamCalls);
    expect(await app.db.$count(schema.bindTickets)).toBe(tickets);
    expect(await app.db.$count(schema.approvalRequests)).toBe(approvals);
    const denied = app.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.reasonCode, 'AMBIGUOUS_SESSION_META'))
      .all();
    expect(denied).toHaveLength(tools.length);
    expect(denied.map(({ tool }) => tool).sort()).toEqual([...tools].sort());
    for (const row of denied) expect(row).toMatchObject({ decision: 'DENY', sessionId: null });
  } finally {
    app.db.$client.close();
    await mock.close();
  }
});
