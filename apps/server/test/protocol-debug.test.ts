import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNotionWorkspace,
  fixtureId,
  scopeRule,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import { loadConfig } from '../src/config.js';
import type { UiResource } from '../src/mcp-extensions.js';
import type { ProtocolEvent } from '../src/protocol-debug.js';
import { startServer } from '../src/server.js';
import {
  approve,
  authorizeQuery,
  BASE,
  bindConversation,
  form,
  httpFetcher,
  human,
  json,
  makeApp,
  mcpAt,
  pkce,
  registerClient,
  seedNotion,
  setupAdmin,
  TOOLS_LIST,
  type Tokens,
} from './helpers.js';

const PROFILE = '/mcp/p/exam-prep';
const PATH_CANARY = 'zq-canary-redirect-path';
const QUERY_CANARY = 'zq-canary-redirect-query';
const CHATGPT_REDIRECT = `https://chatgpt.com/connector_platform_oauth_redirect/${PATH_CANARY}?${QUERY_CANARY}=1`;
const [root, child] = [fixtureId(1), fixtureId(2)];
const TITLE = 'zq-canary-notion-title';
const BODY = 'zq-canary-notion-body';
const SEARCH_QUERY = 'zq-canary-search-query';
const SNIPPET = `zq-canary-notion-snippet ${SEARCH_QUERY}`;
const ROOT_TITLE = 'zq-canary-root-title';

type Client = Awaited<ReturnType<typeof registerClient>>;
type Admin = Awaited<ReturnType<typeof setupAdmin>>;
type RpcEvent = Extract<ProtocolEvent, { event: 'mcp.rpc' }>;

// Computed independently of the gateway's own sha256Hex helper.
const hash = (raw: string) => createHash('sha256').update(raw).digest('hex').slice(0, 12);

function basic(client: Client, secret = client.clientSecret ?? '') {
  const value = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(secret)}`;
  return `Basic ${Buffer.from(value).toString('base64')}`;
}

function rpcEvent(overrides: Partial<RpcEvent>): RpcEvent {
  return {
    event: 'mcp.rpc',
    endpoint: '/mcp',
    status: 200,
    rpcMethod: 'tools/call',
    outcome: 'OK',
    metaPresent: false,
    knownMetaKeys: [],
    unknownMetaKeyCount: 0,
    hostSessionKeyHashes: {},
    mcpSessionIdHash: null,
    ...((overrides.rpcMethod === undefined || overrides.rpcMethod === 'tools/call') && {
      inputResponsesPresent: false,
      requestStatePresent: false,
    }),
    ...overrides,
  };
}

function tokenEvent(overrides: Partial<Extract<ProtocolEvent, { event: 'oauth.token' }>>) {
  return {
    event: 'oauth.token',
    status: 200,
    error: null,
    grantType: 'authorization_code',
    authMethod: 'client_secret_basic',
    resourceParamPresent: false,
    resolvedResource: '/mcp',
    ...overrides,
  };
}

function consentEvent(
  event: 'oauth.authorize' | 'oauth.approve',
  overrides: Partial<Extract<ProtocolEvent, { event: 'oauth.authorize' | 'oauth.approve' }>>,
) {
  return {
    event,
    status: event === 'oauth.authorize' ? 200 : 302,
    error: null,
    outcome: event === 'oauth.authorize' ? 'consent_shown' : 'code_issued',
    resourceParamPresent: true,
    resolvedResource: '/mcp',
    redirectHosts: ['chatgpt.com'],
    ...overrides,
  };
}

let app: ReturnType<typeof makeApp>;
let admin: Admin;
let mock: Awaited<ReturnType<typeof startMockNotionUpstream>>;
let events: ProtocolEvent[];
let all: ProtocolEvent[];
let canaries: string[];

/** Returns and clears the events emitted since the previous call. */
function take() {
  const taken = events.splice(0);
  all.push(...taken);
  return taken;
}

function expectNoLeaks() {
  const serialized = JSON.stringify(all);
  expect(all.length).toBeGreaterThan(0);
  expect(canaries.length).toBeGreaterThan(0);
  for (const canary of canaries) {
    expect(canary.length, 'canary too short to be meaningful').toBeGreaterThanOrEqual(8);
    expect(serialized, canary).not.toContain(canary);
  }
  for (const event of all) {
    for (const [key, value] of Object.entries(event)) {
      if (/Hash$/.test(key) && value !== null) expect(value).toMatch(/^[0-9a-f]{12}$/);
    }
  }
}

function open(debugProtocol?: boolean, uiResources?: readonly UiResource[]) {
  return makeApp({
    debugProtocol,
    uiResources,
    protocolLogger: (event) => events.push(event),
    notionMcpUrl: mock.mcpUrl,
    fetch: mock.fetch,
  });
}

beforeEach(async () => {
  events = [];
  all = [];
  canaries = [PATH_CANARY, QUERY_CANARY, TITLE, BODY, SEARCH_QUERY, SNIPPET, ROOT_TITLE];
  const workspace = createNotionWorkspace([
    { id: root, type: 'page', title: ROOT_TITLE },
    { id: child, type: 'page', title: TITLE, parent: root, body: BODY, highlight: SNIPPET },
  ]);
  mock = await startMockNotionUpstream({ http: false });
  mock.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
});

afterEach(async () => {
  app?.db.$client.close();
  await mock.close();
});

async function login() {
  admin = await setupAdmin(app.fetch);
  canaries.push(admin.csrfToken, admin.cookie, admin.cookie.split('=').slice(1).join('='));
  seedNotion(app, mock, Date.now());
}

async function confidentialClient(method: 'client_secret_basic' | 'client_secret_post') {
  const client = await registerClient(app.fetch, CHATGPT_REDIRECT, {
    token_endpoint_auth_method: method,
    client_name: 'zq-canary-client-name',
  });
  canaries.push('zq-canary-client-name', client.clientId, client.clientSecret ?? '');
  return client;
}

function tokenRequest(
  client: Client,
  grant: Record<string, string>,
  mode: 'client_secret_basic' | 'client_secret_post',
) {
  const params = new URLSearchParams({ client_id: client.clientId, ...grant });
  const headers = new Headers();
  if (mode === 'client_secret_post') params.set('client_secret', client.clientSecret ?? '');
  else {
    params.delete('client_id');
    headers.set('Authorization', basic(client));
  }
  return app.fetch('/token', form(params, headers));
}

async function authorizationCode(client: Client, resource: string | null) {
  const keys = pkce();
  const state = `zq-canary-state-${keys.verifier.slice(0, 8)}`;
  const params = authorizeQuery(client, keys, { state });
  if (resource === null) params.delete('resource');
  else params.set('resource', resource);
  const code = await approve(app.fetch, admin, params);
  canaries.push(keys.verifier, keys.challenge, state, code);
  return {
    grant_type: 'authorization_code',
    redirect_uri: client.redirectUri,
    code,
    code_verifier: keys.verifier,
  };
}

async function issue(client: Client, resource: string | null) {
  const grant = await authorizationCode(client, resource);
  const response = await tokenRequest(client, grant, 'client_secret_basic');
  expect(response.status).toBe(200);
  const tokens = (await response.json()) as Tokens;
  canaries.push(tokens.access_token, tokens.refresh_token);
  take();
  return tokens;
}

async function rpc(
  token: string,
  body: Record<string, unknown>,
  {
    path = '/mcp',
    transportId,
    headers,
  }: { path?: string; transportId?: string; headers?: Record<string, string> } = {},
) {
  const response = await mcpAt(
    app.fetch,
    path,
    token,
    { jsonrpc: '2.0', id: 'zq-canary-rpc-id', ...body },
    { ...headers, ...(transportId ? { 'Mcp-Session-Id': transportId } : {}) },
  );
  return { response, text: await response.text() };
}

function toolCall(name: string, args: object, meta?: object) {
  return {
    method: 'tools/call',
    params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
  };
}

describe('default off', () => {
  it('emits no events through an injected sink', async () => {
    app = open();
    await login();
    const client = await confidentialClient('client_secret_basic');
    const tokens = await issue(client, `${BASE}/mcp`);
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      `/.well-known/oauth-protected-resource${PROFILE}`,
      '/.well-known/oauth-authorization-server',
    ]) {
      expect((await app.fetch(path)).status).toBe(200);
    }
    expect((await app.fetch('/register', json({ redirect_uris: ['x'] }))).status).toBe(400);
    expect((await app.fetch('/mcp')).status).toBe(401);
    expect(
      (await app.fetch('/mcp', { headers: { Authorization: `Bearer ${tokens.access_token}` } }))
        .status,
    ).toBe(405);
    for (const body of [{ method: 'initialize' }, TOOLS_LIST, toolCall('scope_status', {})]) {
      expect((await rpc(tokens.access_token, body)).response.status).toBe(200);
    }
    expect(events).toEqual([]);
    expect(all).toEqual([]);
  });
});

describe('production configuration path', () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'scopemcp-protocol-debug-'));
    mkdirSync(join(dir, 'web'));
    writeFileSync(join(dir, 'web', 'index.html'), '<title>ScopeMCP</title>');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close();
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(extra: Record<string, string>) {
    const config = loadConfig({
      HOST: '127.0.0.1',
      DATABASE_PATH: join(dir, 'scope.db'),
      WEB_DIST: join(dir, 'web'),
      PUBLIC_BASE_URL: BASE,
      ...extra,
    });
    server = await startServer({ ...config, port: 0 });
    return httpFetcher(server.url);
  }

  const PRODUCTION_CANARIES = [
    'zq-canary-prod-bearer',
    'zq-canary-prod-transport',
    'zq-canary-prod-grant',
    'zq-canary-prod-client-secret',
    'zq-canary-prod-client-id',
  ];

  /** Sends requests carrying caller-controlled canaries to /mcp and /token. */
  async function canaryRequests(fetch: ReturnType<typeof httpFetcher>) {
    const rejected = await fetch('/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer zq-canary-prod-bearer',
        'Mcp-Session-Id': 'zq-canary-prod-transport',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(rejected.status).toBe(401);
    const token = await fetch(
      '/token',
      form(
        new URLSearchParams({
          grant_type: 'zq-canary-prod-grant',
          client_id: 'zq-canary-prod-client-id',
          client_secret: 'zq-canary-prod-client-secret',
        }),
      ),
    );
    expect(token.status).toBe(401);
  }

  it('logs nothing by default', async () => {
    const fetch = await start({});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect((await fetch('/.well-known/oauth-authorization-server')).status).toBe(200);
    expect((await fetch('/.well-known/oauth-protected-resource/mcp')).status).toBe(200);
    await canaryRequests(fetch);
    expect(log).not.toHaveBeenCalled();
  });

  it.each(['1', 'TRUE'])(
    'logs structured JSON lines when SCOPEMCP_DEBUG_PROTOCOL=%s',
    async (value) => {
      const fetch = await start({ SCOPEMCP_DEBUG_PROTOCOL: value });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect((await fetch('/.well-known/oauth-authorization-server')).status).toBe(200);
      expect((await fetch('/.well-known/oauth-protected-resource/mcp')).status).toBe(200);
      expect(log).toHaveBeenCalledTimes(2);
      const lines = log.mock.calls.map((args) => {
        expect(args).toHaveLength(1);
        expect(typeof args[0]).toBe('string');
        return JSON.parse(args[0] as string) as unknown;
      });
      expect(lines).toEqual([
        {
          type: 'scopemcp.protocol_debug',
          event: 'oauth.discovery',
          endpoint: '/.well-known/oauth-authorization-server',
          status: 200,
          resolvedResource: null,
        },
        {
          type: 'scopemcp.protocol_debug',
          event: 'oauth.discovery',
          endpoint: '/.well-known/oauth-protected-resource/mcp',
          status: 200,
          resolvedResource: '/mcp',
        },
      ]);

      log.mockClear();
      await canaryRequests(fetch);
      const captured = JSON.stringify(log.mock.calls);
      expect(log.mock.calls.map(([line]) => JSON.parse(line as string) as unknown)).toEqual([
        {
          type: 'scopemcp.protocol_debug',
          event: 'mcp.http',
          endpoint: '/mcp',
          httpMethod: 'POST',
          status: 401,
          error: 'invalid_token',
          authorizationPresent: true,
          mcpSessionIdHash: hash('zq-canary-prod-transport'),
        },
        {
          type: 'scopemcp.protocol_debug',
          event: 'oauth.token',
          status: 401,
          error: 'invalid_client',
          grantType: 'unknown',
          authMethod: 'client_secret_post',
          resourceParamPresent: false,
          resolvedResource: null,
        },
      ]);
      for (const canary of PRODUCTION_CANARIES) expect(captured).not.toContain(canary);
    },
  );
});

describe('debug enabled', () => {
  beforeEach(async () => {
    app = open(true);
    await login();
    take();
  });

  it('records OAuth discovery, registration, consent and token metadata', async () => {
    for (const [path, endpoint, status, resolvedResource] of [
      [
        '/.well-known/oauth-protected-resource',
        '/.well-known/oauth-protected-resource',
        200,
        '/mcp',
      ],
      [
        '/.well-known/oauth-protected-resource/mcp',
        '/.well-known/oauth-protected-resource/mcp',
        200,
        '/mcp',
      ],
      [
        `/.well-known/oauth-protected-resource${PROFILE}`,
        '/.well-known/oauth-protected-resource/mcp/p/:slug',
        200,
        '/mcp/p/:slug',
      ],
      [
        '/.well-known/oauth-protected-resource/mcp/p/ZQ-CANARY-SLUG',
        '/.well-known/oauth-protected-resource/mcp/p/:slug',
        404,
        null,
      ],
      [
        '/.well-known/oauth-authorization-server',
        '/.well-known/oauth-authorization-server',
        200,
        null,
      ],
    ] as const) {
      expect((await app.fetch(path)).status).toBe(status);
      expect(take()).toEqual([{ event: 'oauth.discovery', endpoint, status, resolvedResource }]);
    }
    canaries.push('ZQ-CANARY-SLUG', 'exam-prep');

    const client = await confidentialClient('client_secret_basic');
    expect(take()).toEqual([
      {
        event: 'oauth.register',
        status: 201,
        error: null,
        authMethod: 'client_secret_basic',
        redirectHosts: ['chatgpt.com'],
      },
    ]);
    const postClient = await confidentialClient('client_secret_post');
    expect(take()).toMatchObject([{ status: 201, authMethod: 'client_secret_post' }]);
    const rejectedUri = 'https://zq-canary-evil.example/zq-canary-rejected-path';
    canaries.push(
      rejectedUri,
      'zq-canary-evil',
      'zq-canary-rejected-path',
      'zq-canary-auth-method',
    );
    for (const [body, error, authMethod, redirectHosts] of [
      [
        { redirect_uris: [rejectedUri], token_endpoint_auth_method: 'client_secret_basic' },
        'invalid_redirect_uri',
        null,
        null,
      ],
      [
        {
          redirect_uris: [CHATGPT_REDIRECT, 'https://claude.ai/cb'],
          token_endpoint_auth_method: 'zq-canary-auth-method',
        },
        'invalid_client_metadata',
        'unknown',
        ['chatgpt.com', 'claude.ai'],
      ],
    ] as const) {
      expect((await app.fetch('/register', json(body))).status).toBe(400);
      expect(take()).toEqual([
        { event: 'oauth.register', status: 400, error, authMethod, redirectHosts },
      ]);
    }

    // Consent: omitted resource defaults to /mcp, a profile resource is kept, a bad one fails.
    const keys = pkce();
    canaries.push(keys.verifier, keys.challenge);
    const invalidResource = 'https://zq-canary-evil.example/zq-canary-resource';
    canaries.push(invalidResource, 'zq-canary-resource');
    for (const [resource, expected] of [
      [null, { resourceParamPresent: false }],
      [`${BASE}${PROFILE}/`, { resolvedResource: '/mcp/p/:slug' }],
      [
        invalidResource,
        {
          status: 400,
          error: 'invalid_target',
          outcome: null,
          resolvedResource: null,
          redirectHosts: null,
        },
      ],
    ] as const) {
      const params = authorizeQuery(client, keys, { state: 'zq-canary-state-consent' });
      if (resource === null) params.delete('resource');
      else params.set('resource', resource);
      const consent = await app.fetch(`/authorize?${params}`, {
        headers: { Cookie: admin.cookie },
      });
      expect(consent.status).toBe(expected.status ?? 200);
      expect(take()).toEqual([consentEvent('oauth.authorize', expected)]);

      const body = new URLSearchParams(params);
      body.set('action', 'approve');
      body.set('csrf_token', admin.csrfToken);
      const approved = await app.fetch('/authorize/approve', form(body, { Cookie: admin.cookie }));
      expect(approved.status).toBe(expected.status ?? 302);
      canaries.push(
        new URL(approved.headers.get('Location') ?? `${BASE}/`).searchParams.get('code') ??
          'zq-no-code',
      );
      expect(take()).toEqual([consentEvent('oauth.approve', expected)]);
    }
    canaries.push('zq-canary-state-consent');
    const loggedOut = await app.fetch(`/authorize?${authorizeQuery(client, keys)}`);
    expect(loggedOut.status).toBe(401);
    expect(take()).toEqual([
      consentEvent('oauth.authorize', { status: 401, outcome: 'login_required' }),
    ]);
    const denied = new URLSearchParams(authorizeQuery(client, keys));
    denied.set('action', 'deny');
    denied.set('csrf_token', admin.csrfToken);
    expect(
      (await app.fetch('/authorize/approve', form(denied, { Cookie: admin.cookie }))).status,
    ).toBe(302);
    expect(take()).toEqual([consentEvent('oauth.approve', { outcome: 'access_denied' })]);
    denied.set('csrf_token', 'zq-canary-forged-csrf');
    canaries.push('zq-canary-forged-csrf');
    expect(
      (await app.fetch('/authorize/approve', form(denied, { Cookie: admin.cookie }))).status,
    ).toBe(403);
    expect(take()).toEqual([
      consentEvent('oauth.approve', {
        status: 403,
        error: 'csrf_invalid',
        outcome: null,
        resolvedResource: null,
        redirectHosts: null,
      }),
    ]);

    // Token: an omitted resource inherits the profile resource bound to the code or token.
    const profileGrant = await authorizationCode(client, `${BASE}${PROFILE}`);
    take();
    const exchanged = await tokenRequest(client, profileGrant, 'client_secret_basic');
    expect(exchanged.status).toBe(200);
    const tokens = (await exchanged.json()) as Tokens;
    canaries.push(tokens.access_token, tokens.refresh_token);
    expect(take()).toEqual([tokenEvent({ resolvedResource: '/mcp/p/:slug' })]);
    const refreshed = await tokenRequest(
      client,
      { grant_type: 'refresh_token', refresh_token: tokens.refresh_token },
      'client_secret_basic',
    );
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.json()) as Tokens;
    canaries.push(rotated.access_token, rotated.refresh_token);
    expect(take()).toEqual([
      tokenEvent({ grantType: 'refresh_token', resolvedResource: '/mcp/p/:slug' }),
    ]);
    const mismatched = await tokenRequest(
      client,
      {
        grant_type: 'refresh_token',
        refresh_token: rotated.refresh_token,
        resource: `${BASE}/mcp`,
      },
      'client_secret_basic',
    );
    expect(mismatched.status).toBe(400);
    expect(await mismatched.json()).toEqual({ error: 'invalid_target' });
    expect(take()).toEqual([
      tokenEvent({
        status: 400,
        error: 'invalid_target',
        grantType: 'refresh_token',
        resourceParamPresent: true,
        resolvedResource: null,
      }),
    ]);
    const explicit = await tokenRequest(
      client,
      {
        grant_type: 'refresh_token',
        refresh_token: rotated.refresh_token,
        resource: `${BASE}${PROFILE}`,
      },
      'client_secret_basic',
    );
    expect(explicit.status).toBe(200);
    const explicitTokens = (await explicit.json()) as Tokens;
    canaries.push(explicitTokens.access_token, explicitTokens.refresh_token);
    expect(take()).toEqual([
      tokenEvent({
        grantType: 'refresh_token',
        resourceParamPresent: true,
        resolvedResource: '/mcp/p/:slug',
      }),
    ]);

    const mismatchedCode = await authorizationCode(client, `${BASE}${PROFILE}`);
    take();
    const wrongTarget = await tokenRequest(
      client,
      { ...mismatchedCode, resource: `${BASE}/mcp` },
      'client_secret_basic',
    );
    expect(wrongTarget.status).toBe(400);
    expect(take()).toEqual([
      tokenEvent({
        status: 400,
        error: 'invalid_target',
        resourceParamPresent: true,
        resolvedResource: null,
      }),
    ]);
    const defaultGrant = await authorizationCode(postClient, null);
    take();
    const posted = await tokenRequest(postClient, defaultGrant, 'client_secret_post');
    expect(posted.status).toBe(200);
    const postedTokens = (await posted.json()) as Tokens;
    canaries.push(postedTokens.access_token, postedTokens.refresh_token);
    expect(take()).toEqual([tokenEvent({ authMethod: 'client_secret_post' })]);

    canaries.push('zq-canary-grant-type');
    const unsupported = await tokenRequest(
      client,
      { grant_type: 'zq-canary-grant-type' },
      'client_secret_basic',
    );
    expect(unsupported.status).toBe(400);
    expect(take()).toEqual([
      tokenEvent({
        status: 400,
        error: 'unsupported_grant_type',
        grantType: 'unknown',
        resolvedResource: null,
      }),
    ]);
    const badBasicPayload = Buffer.from(`${client.clientId}:zq-canary-wrong-secret`).toString(
      'base64',
    );
    canaries.push(
      'zq-canary-wrong-secret',
      badBasicPayload,
      'zq-canary-not-base64',
      'zq-canary-bearer',
    );
    for (const [authorization, authMethod] of [
      [`Basic ${badBasicPayload}`, 'client_secret_basic'],
      ['Basic zq-canary-not-base64!', 'client_secret_basic'],
      ['Bearer zq-canary-bearer', 'unknown'],
    ] as const) {
      const response = await app.fetch(
        '/token',
        form(
          new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: explicitTokens.refresh_token,
          }),
          {
            Authorization: authorization,
          },
        ),
      );
      expect(response.status).toBe(401);
      expect(take()).toEqual([
        tokenEvent({
          status: 401,
          error: 'invalid_client',
          grantType: 'refresh_token',
          authMethod,
          resolvedResource: null,
        }),
      ]);
    }
    expectNoLeaks();
  });

  it('records MCP metadata for host-bound, signed-session and Profile URL flows', async () => {
    const client = await confidentialClient('client_secret_basic');
    const { access_token: token } = await issue(client, null);
    const hostKey = 'zq-canary-openai-session-value';
    canaries.push(hostKey);
    const ticket = await bindConversation(
      app.fetch,
      token,
      admin,
      hostKey,
      scopeRule(root, true).selector,
      'openai/session',
    );
    canaries.push(ticket ?? 'zq-missing-ticket');
    take();

    const discover = await rpc(token, { method: 'server/discover' });
    expect(discover.response.status).toBe(200);
    expect(take()).toEqual([rpcEvent({ rpcMethod: 'server/discover' })]);
    const initialized = await rpc(token, {
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    const transportId = initialized.response.headers.get('Mcp-Session-Id');
    if (!transportId) throw new Error('Missing Mcp-Session-Id');
    canaries.push(transportId);
    expect(take()).toEqual([
      rpcEvent({
        rpcMethod: 'initialize',
        protocolVersion: '2025-06-18',
        issuedMcpSessionIdHash: hash(transportId),
      }),
    ]);
    const opts = { transportId };
    expect((await rpc(token, { method: 'ping' }, opts)).response.status).toBe(200);
    expect(take()).toEqual([rpcEvent({ rpcMethod: 'ping', mcpSessionIdHash: hash(transportId) })]);
    expect((await rpc(token, TOOLS_LIST, opts)).text).toContain('notion_fetch');
    expect(take()).toEqual([
      rpcEvent({ rpcMethod: 'tools/list', mcpSessionIdHash: hash(transportId) }),
    ]);

    const meta = { 'openai/session': hostKey, 'zq-canary-meta-key': 'zq-canary-meta-value' };
    canaries.push('zq-canary-meta-key', 'zq-canary-meta-value');
    const hostMeta = {
      metaPresent: true,
      knownMetaKeys: ['openai/session' as const],
      unknownMetaKeyCount: 1,
      hostSessionKeyHashes: { 'openai/session': hash(hostKey) },
      mcpSessionIdHash: hash(transportId),
      sessionTokenPresent: false,
      outcome: 'ADAPTER_OK',
    };
    const fetched = await rpc(token, toolCall('notion_fetch', { id: child }, meta), opts);
    expect(fetched.text).toContain(TITLE);
    expect(fetched.text).toContain(BODY);
    expect(JSON.parse(fetched.text).result.isError).toBe(false);
    expect(take()).toEqual([rpcEvent({ ...hostMeta, toolName: 'notion_fetch' })]);
    const searched = await rpc(
      token,
      toolCall('notion_search', { query: SEARCH_QUERY }, meta),
      opts,
    );
    expect(searched.text).toContain(SNIPPET);
    expect(searched.text).toContain(TITLE);
    expect(JSON.parse(searched.text).result.isError).toBe(false);
    expect(take()).toEqual([rpcEvent({ ...hostMeta, toolName: 'notion_search' })]);
    canaries.push(child, root);

    // Signed session code with a transport session ID.
    const signed = await app.fetch(
      '/api/signed-sessions',
      human(admin, {
        body: { label: 'zq-canary-signed-label', adapterId: 'notion', rules: [scopeRule(root)] },
      }),
    );
    expect(signed.status).toBe(201);
    const { sessionToken } = (await signed.json()) as { sessionToken: string };
    canaries.push(sessionToken, 'zq-canary-signed-label');
    const signedTransport = 'zq-canary-client-transport-id';
    canaries.push(signedTransport);
    for (let turn = 0; turn < 2; turn++) {
      const signedFetch = await rpc(
        token,
        toolCall('notion_fetch', { id: child, session_token: sessionToken }),
        { transportId: signedTransport },
      );
      expect(signedFetch.text).toContain(BODY);
      expect(take()).toEqual([
        rpcEvent({
          toolName: 'notion_fetch',
          outcome: 'ADAPTER_OK',
          sessionTokenPresent: true,
          mcpSessionIdHash: hash(signedTransport),
        }),
      ]);
    }

    // Profile URL.
    const profile = await app.fetch(
      '/api/profiles',
      human(admin, { body: { slug: 'exam-prep', adapterId: 'notion', rules: [scopeRule(root)] } }),
    );
    expect(profile.status).toBe(201);
    canaries.push('exam-prep');
    const profileTokens = await issue(client, `${BASE}${PROFILE}`);
    const profileFetch = await rpc(
      profileTokens.access_token,
      toolCall('notion_fetch', { id: child }),
      { path: PROFILE },
    );
    expect(profileFetch.text).toContain(BODY);
    expect(take()).toEqual([
      rpcEvent({
        endpoint: '/mcp/p/:slug',
        toolName: 'notion_fetch',
        outcome: 'ADAPTER_OK',
        sessionTokenPresent: false,
      }),
    ]);
    expectNoLeaks();
  });

  it('records MCP failures without echoing caller-controlled strings', async () => {
    const client = await confidentialClient('client_secret_basic');
    const { access_token: token } = await issue(client, null);
    const rawTransport = 'zq-canary-raw-mcp-session-id';
    canaries.push(rawTransport, 'zq-canary-bad-bearer');

    for (const [path, endpoint] of [
      ['/mcp', '/mcp'],
      [PROFILE, '/mcp/p/:slug'],
    ] as const) {
      expect((await app.fetch(path, { method: 'POST' })).status).toBe(401);
      expect(
        (
          await app.fetch(path, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer zq-canary-bad-bearer',
              'Mcp-Session-Id': rawTransport,
            },
          })
        ).status,
      ).toBe(401);
      expect(take()).toEqual([
        {
          event: 'mcp.http',
          endpoint,
          httpMethod: 'POST',
          status: 401,
          error: 'invalid_token',
          authorizationPresent: false,
          mcpSessionIdHash: null,
        },
        {
          event: 'mcp.http',
          endpoint,
          httpMethod: 'POST',
          status: 401,
          error: 'invalid_token',
          authorizationPresent: true,
          mcpSessionIdHash: hash(rawTransport),
        },
      ]);
    }
    for (const method of ['GET', 'DELETE'] as const) {
      const response = await app.fetch('/mcp', {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Mcp-Session-Id': rawTransport },
      });
      expect(response.status).toBe(405);
      expect(take()).toEqual([
        {
          event: 'mcp.http',
          endpoint: '/mcp',
          httpMethod: method,
          status: 405,
          error: 'method_not_allowed',
          authorizationPresent: true,
          mcpSessionIdHash: hash(rawTransport),
        },
      ]);
    }

    canaries.push(
      'zq-canary-rpc-method',
      'zq-canary-tool-name',
      'zq-canary-meta-name',
      'zq-canary-meta-data',
      'zq-canary-claude-key',
      'zq-canary-chatgpt-key',
      'zq-canary-argument',
      'zq-canary-rpc-id',
      'zq-canary-notification',
      'zq-canary-protocol',
    );
    const unknownMethod = await rpc(token, {
      method: 'zq-canary-rpc-method',
      params: { _meta: { 'zq-canary-meta-name': 'zq-canary-meta-data' } },
    });
    expect(JSON.parse(unknownMethod.text).error.code).toBe(-32601);
    const custom = { metaPresent: true, knownMetaKeys: [], unknownMetaKeyCount: 1 };
    expect(take()).toEqual([
      rpcEvent({ rpcMethod: 'unknown', outcome: 'METHOD_NOT_FOUND', ...custom }),
    ]);
    const unknownTool = await rpc(
      token,
      toolCall(
        'zq-canary-tool-name',
        { note: 'zq-canary-argument' },
        { 'zq-canary-meta-name': 'zq-canary-meta-data' },
      ),
    );
    expect(JSON.parse(unknownTool.text).error).toEqual({ code: -32602, message: 'Unknown tool' });
    expect(take()).toEqual([
      rpcEvent({
        toolName: 'unknown',
        outcome: 'UNKNOWN_TOOL',
        sessionTokenPresent: false,
        ...custom,
      }),
    ]);
    const both = {
      'com.anthropic/session': 'zq-canary-claude-key',
      'openai/session': 'zq-canary-chatgpt-key',
    };
    const ambiguous = await rpc(token, toolCall('scope_status', {}, both));
    expect(JSON.parse(ambiguous.text).result.structuredContent.error).toBe(
      'AMBIGUOUS_SESSION_META',
    );
    expect(take()).toEqual([
      rpcEvent({
        toolName: 'scope_status',
        outcome: 'AMBIGUOUS_SESSION_META',
        sessionTokenPresent: false,
        metaPresent: true,
        knownMetaKeys: ['com.anthropic/session', 'openai/session'],
        hostSessionKeyHashes: {
          'com.anthropic/session': hash('zq-canary-claude-key'),
          'openai/session': hash('zq-canary-chatgpt-key'),
        },
      }),
    ]);

    const signed = await app.fetch(
      '/api/signed-sessions',
      human(admin, { body: { adapterId: 'notion', rules: [scopeRule(root)] } }),
    );
    const { sessionToken } = (await signed.json()) as { sessionToken: string };
    canaries.push(sessionToken);
    const mixed = await rpc(
      token,
      toolCall(
        'notion_fetch',
        { id: child, session_token: sessionToken },
        { 'openai/session': 'zq-canary-chatgpt-key' },
      ),
      { transportId: rawTransport },
    );
    expect(JSON.parse(mixed.text).result.structuredContent.error).toBe('SESSION_HOPPING_DETECTED');
    expect(take()).toEqual([
      rpcEvent({
        toolName: 'notion_fetch',
        outcome: 'SESSION_HOPPING_DETECTED',
        sessionTokenPresent: true,
        metaPresent: true,
        knownMetaKeys: ['openai/session'],
        hostSessionKeyHashes: { 'openai/session': hash('zq-canary-chatgpt-key') },
        mcpSessionIdHash: hash(rawTransport),
      }),
    ]);
    const invalid = await rpc(
      token,
      toolCall('notion_fetch', { id: child, session_token: `${sessionToken}0` }),
    );
    expect(JSON.parse(invalid.text).result.structuredContent.error).toBe('INVALID_SESSION_TOKEN');
    expect(take()).toEqual([
      rpcEvent({
        toolName: 'notion_fetch',
        outcome: 'INVALID_SESSION_TOKEN',
        sessionTokenPresent: true,
      }),
    ]);

    const initialize = await rpc(token, {
      method: 'initialize',
      params: { protocolVersion: 'zq-canary-protocol' },
    });
    const issued = initialize.response.headers.get('Mcp-Session-Id') ?? '';
    canaries.push(issued);
    expect(take()).toEqual([
      rpcEvent({
        rpcMethod: 'initialize',
        protocolVersion: '2025-11-25',
        issuedMcpSessionIdHash: hash(issued),
      }),
    ]);
    const notification = await mcpAt(app.fetch, '/mcp', token, {
      jsonrpc: '2.0',
      method: 'zq-canary-notification',
    });
    expect(notification.status).toBe(202);
    expect(take()).toEqual([
      rpcEvent({ rpcMethod: 'unknown', status: 202, outcome: 'NOTIFICATION_ACCEPTED' }),
    ]);
    const parse = await app.fetch('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{"zq-canary-broken-json',
    });
    canaries.push('zq-canary-broken-json');
    expect(parse.status).toBe(400);
    expect(take()).toEqual([rpcEvent({ rpcMethod: null, status: 400, outcome: 'PARSE_ERROR' })]);
    expectNoLeaks();
  });

  it('records MCP 2026-07-28 metadata, declared versions and header mismatches', async () => {
    const client = await confidentialClient('client_secret_basic');
    const { access_token: token } = await issue(client, null);
    const VERSION = 'io.modelcontextprotocol/protocolVersion' as const;
    const CLIENT_INFO = 'io.modelcontextprotocol/clientInfo' as const;
    const CLIENT_CAPS = 'io.modelcontextprotocol/clientCapabilities' as const;
    const hostKey = 'zq-canary-2026-openai-session';
    const standardMeta = {
      [VERSION]: '2026-07-28',
      [CLIENT_INFO]: { name: 'zq-canary-client-info-name', version: 'zq-canary-client-info-ver' },
      [CLIENT_CAPS]: { 'zq-canary-capability-key': { flag: 'zq-canary-capability-value' } },
      'openai/session': hostKey,
    };
    canaries.push(
      hostKey,
      'zq-canary-client-info-name',
      'zq-canary-client-info-ver',
      'zq-canary-capability-key',
      'zq-canary-capability-value',
    );
    const standard = {
      metaPresent: true,
      knownMetaKeys: ['openai/session' as const, VERSION, CLIENT_INFO, CLIENT_CAPS],
      unknownMetaKeyCount: 0,
      hostSessionKeyHashes: { 'openai/session': hash(hostKey) },
      protocolVersion: '2026-07-28',
    };

    // (1) 2026-07-28 discover, list and call with all standard metadata keys.
    const discover = await rpc(token, {
      method: 'server/discover',
      params: { _meta: standardMeta },
    });
    expect(JSON.parse(discover.text).result.resultType).toBe('complete');
    expect(take()).toEqual([rpcEvent({ rpcMethod: 'server/discover', ...standard })]);
    const listed = await rpc(token, { method: 'tools/list', params: { _meta: standardMeta } });
    expect(JSON.parse(listed.text).result.cacheScope).toBe('private');
    expect(take()).toEqual([rpcEvent({ rpcMethod: 'tools/list', ...standard })]);
    const called = await rpc(token, toolCall('scope_status', {}, standardMeta));
    expect(JSON.parse(called.text).result.resultType).toBe('complete');
    expect(take()).toEqual([
      rpcEvent({ ...standard, toolName: 'scope_status', sessionTokenPresent: false }),
    ]);
    canaries.push('zq-canary-2026-extra-key', 'zq-canary-2026-extra-value');
    await rpc(token, {
      method: 'tools/list',
      params: {
        _meta: { ...standardMeta, 'zq-canary-2026-extra-key': 'zq-canary-2026-extra-value' },
      },
    });
    expect(take()).toEqual([
      rpcEvent({ rpcMethod: 'tools/list', ...standard, unknownMetaKeyCount: 1 }),
    ]);
    // Non-string client metadata never becomes a host session hash.
    await rpc(token, {
      method: 'tools/list',
      params: { _meta: { [CLIENT_INFO]: 'zq-canary-client-info-string' } },
    });
    canaries.push('zq-canary-client-info-string');
    expect(take()).toEqual([
      rpcEvent({ rpcMethod: 'tools/list', metaPresent: true, knownMetaKeys: [CLIENT_INFO] }),
    ]);

    // (2) Header-only and (3) metadata-only declarations.
    canaries.push('zq-canary-header-version', 'zq-canary-meta-version');
    for (const [declared, logged] of [
      ['2026-07-28', '2026-07-28'],
      ['2025-06-18', '2025-06-18'],
      ['zq-canary-header-version', 'unknown'],
    ] as const) {
      const response = await rpc(token, TOOLS_LIST, {
        headers: { 'MCP-Protocol-Version': declared },
      });
      expect(response.response.status).toBe(200);
      expect(take()).toEqual([rpcEvent({ rpcMethod: 'tools/list', protocolVersion: logged })]);
    }
    for (const [declared, logged] of [
      ['2026-07-28', '2026-07-28'],
      ['2025-06-18', '2025-06-18'],
      ['zq-canary-meta-version', 'unknown'],
    ] as const) {
      const response = await rpc(token, {
        method: 'tools/list',
        params: { _meta: { [VERSION]: declared } },
      });
      expect(response.response.status).toBe(200);
      expect(take()).toEqual([
        rpcEvent({
          rpcMethod: 'tools/list',
          protocolVersion: logged,
          metaPresent: true,
          knownMetaKeys: [VERSION],
        }),
      ]);
    }

    // (4) Undeclared legacy requests omit protocolVersion; initialize logs the negotiated one.
    await rpc(token, TOOLS_LIST);
    expect(take()).toEqual([rpcEvent({ rpcMethod: 'tools/list' })]);
    canaries.push('zq-canary-init-version');
    const initialize = await rpc(token, {
      method: 'initialize',
      params: { protocolVersion: 'zq-canary-init-version' },
    });
    const issued = initialize.response.headers.get('Mcp-Session-Id') ?? '';
    canaries.push(issued);
    expect(take()).toEqual([
      rpcEvent({
        rpcMethod: 'initialize',
        protocolVersion: '2025-11-25',
        issuedMcpSessionIdHash: hash(issued),
      }),
    ]);

    // (5) Contradictory canary headers.
    const encodedName = Buffer.from('zq-canary-encoded-name').toString('base64');
    canaries.push(
      'zq-canary-method-header',
      'zq-canary-name-header',
      'zq-canary-encoded-name',
      encodedName,
      'zq-canary-malformed-sentinel',
      'zq-canary-version-header',
    );
    const mismatch = { status: 400, outcome: 'HEADER_MISMATCH' };
    for (const [headers, extra] of [
      [{ 'Mcp-Method': 'zq-canary-method-header' }, {}],
      [{ 'Mcp-Name': 'zq-canary-name-header' }, {}],
      [{ 'Mcp-Name': `=?base64?${encodedName}?=` }, {}],
      [{ 'Mcp-Name': '=?base64?zq-canary-malformed-sentinel?=' }, {}],
      [{ 'MCP-Protocol-Version': 'zq-canary-version-header' }, { protocolVersion: 'unknown' }],
    ] as const) {
      const response = await rpc(
        token,
        toolCall('scope_status', {}, { [VERSION]: '2026-07-28', 'openai/session': hostKey }),
        { headers },
      );
      expect(response.response.status).toBe(400);
      expect(JSON.parse(response.text).error.code).toBe(-32020);
      expect(take()).toEqual([
        rpcEvent({
          ...mismatch,
          protocolVersion: '2026-07-28',
          metaPresent: true,
          knownMetaKeys: ['openai/session', VERSION],
          hostSessionKeyHashes: { 'openai/session': hash(hostKey) },
          ...extra,
        }),
      ]);
    }
    expectNoLeaks();
  });

  it('never lets a failing sink change protocol responses', async () => {
    app.db.$client.close();
    app = makeApp({
      debugProtocol: true,
      protocolLogger: () => {
        throw new Error('zq-canary-sink-failure');
      },
    });
    const discovery = await app.fetch('/.well-known/oauth-authorization-server');
    expect(discovery.status).toBe(200);
    expect((await app.fetch('/mcp', { method: 'POST' })).status).toBe(401);
  });
});

it('AC-5 allowlists resource methods and logs MRTR fields only by presence', async () => {
  const uri = 'ui://zq-canary-registered-uri';
  const unknownUri = 'ui://zq-canary-unknown-uri';
  const requestState = 'zq-canary-request-state';
  const inputKey = 'zq-canary-input-key';
  const inputValue = 'zq-canary-input-value';
  const html = '<p>zq-canary-ui-content</p>';
  canaries.push(uri, unknownUri, requestState, inputKey, inputValue, html, 'zq-canary-rpc-id');
  app = open(true, [{ uri, html, name: 'test resource' }]);
  await login();
  const client = await confidentialClient('client_secret_basic');
  const { access_token: token } = await issue(client, `${BASE}/mcp`);
  const headers = { 'MCP-Protocol-Version': '2026-07-28' };
  for (const [method, params, outcome] of [
    ['resources/list', {}, 'OK'],
    ['resources/read', { uri }, 'OK'],
    ['resources/read', { uri: unknownUri }, 'RESOURCE_NOT_FOUND'],
  ] as const) {
    const result = await rpc(token, { method, params }, { headers });
    expect(result.response.status).toBe(200);
    expect(take()).toStrictEqual([
      rpcEvent({ rpcMethod: method, outcome, protocolVersion: '2026-07-28' }),
    ]);
  }

  const inputResponses = { [inputKey]: { action: 'accept', content: { value: inputValue } } };
  for (const extra of [{ requestState, inputResponses }, { requestState }, { inputResponses }]) {
    const call = toolCall('scope_status', {}, { 'com.anthropic/session': 'debug-test-session' });
    const result = await rpc(token, { ...call, params: { ...call.params, ...extra } }, { headers });
    expect(JSON.parse(result.text).result.isError).toBe(false);
    expect(take()).toStrictEqual([
      rpcEvent({
        toolName: 'scope_status',
        outcome: 'OK',
        protocolVersion: '2026-07-28',
        metaPresent: true,
        knownMetaKeys: ['com.anthropic/session'],
        hostSessionKeyHashes: { 'com.anthropic/session': hash('debug-test-session') },
        sessionTokenPresent: false,
        inputResponsesPresent: Object.hasOwn(extra, 'inputResponses'),
        requestStatePresent: Object.hasOwn(extra, 'requestState'),
      }),
    ]);
  }
  expectNoLeaks();
});
