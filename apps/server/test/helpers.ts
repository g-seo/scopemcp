import { randomUUID } from 'node:crypto';
import { gdriveAdapter } from '@scopemcp/adapter-gdrive';
import { notionAdapter } from '@scopemcp/adapter-notion';
import {
  AdapterRegistry,
  accountKeyHash,
  type Database,
  loadVaultKeyring,
  schema,
  type VaultKeyring,
} from '@scopemcp/core';
import { openDatabase } from '@scopemcp/core/node';
import type { Hono } from 'hono';
import { expect } from 'vitest';
import {
  MOCK_NOTION_PERSON_ID,
  type MockNotionUpstream,
} from '../../../packages/core/test/support/mock-notion-upstream.js';
import { createApp, createSessionCaps } from '../src/app.js';
import type { GoogleConfig } from '../src/config.js';
import type { McpToolHandler, UiResource } from '../src/mcp-extensions.js';
import { nodeUi } from '../src/node-ui.js';
import { createOriginPinningApp } from '../src/origin-pin.js';
import type { ProtocolLogger } from '../src/protocol-debug.js';
import { pkceChallengeS256, randomToken, sha256Hex } from '../src/security.js';
import { createUpstreamServices } from '../src/upstream.js';

export type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;
export const BASE = 'http://127.0.0.1:3000';
export const TEST_SETUP_CODE = 'test-setup-code-41b8fa';
export const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
export const TOOLS_LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

export function appFetcher(app: Hono): Fetcher {
  return async (path, init) => app.request(path, init);
}

export function httpFetcher(baseUrl: string): Fetcher {
  return (path, init) => fetch(baseUrl + path, { ...init, redirect: 'manual' });
}

function makeDependencies({
  dbPath = ':memory:',
  clock,
  approvalTtlMs,
  webDist = '.',
  notionMcpUrl,
  setupCode,
  fetch,
  vaultKeyring = loadVaultKeyring({ databasePath: dbPath }),
  transportSessionLimitPerUser,
  debugProtocol,
  protocolLogger,
  mcpTools,
  uiResources,
  google,
  revocationTimeoutMs,
}: {
  dbPath?: string;
  google?: GoogleConfig;
  revocationTimeoutMs?: number;
  vaultKeyring?: VaultKeyring;
  clock?: () => number;
  approvalTtlMs?: number;
  webDist?: string;
  notionMcpUrl?: string;
  setupCode?: string;
  fetch?: typeof globalThis.fetch;
  transportSessionLimitPerUser?: number;
  debugProtocol?: boolean;
  protocolLogger?: ProtocolLogger;
  mcpTools?: readonly McpToolHandler[];
  uiResources?: readonly UiResource[];
} = {}) {
  const db = openDatabase(dbPath);
  const upstream = createUpstreamServices({
    db,
    vaultKeyring,
    now: clock,
    fetch,
    google,
    revocationTimeoutMs,
  });
  const sessionCaps = createSessionCaps(db);
  return {
    db,
    adapters: new AdapterRegistry([notionAdapter, gdriveAdapter]),
    registerUi: nodeUi(webDist),
    now: clock,
    approvalTtlMs,
    notionMcpUrl,
    setupCode,
    upstream,
    sessionCaps,
    transportSessionLimitPerUser,
    debugProtocol,
    protocolLogger,
    mcpTools,
    uiResources,
  };
}

type TestDependencies = NonNullable<Parameters<typeof makeDependencies>[0]>;

export function makeApp({
  publicBaseUrl = BASE,
  ...options
}: TestDependencies & { publicBaseUrl?: string } = {}) {
  const deps = makeDependencies(options);
  const app = createApp({ ...deps, publicBaseUrl });
  const { db, upstream, sessionCaps } = deps;
  return { db, fetch: appFetcher(app), upstream, sessionCaps };
}

export function makeOriginPinningApp(options?: TestDependencies) {
  const deps = makeDependencies(options);
  const gateway = createOriginPinningApp(deps);
  return {
    db: deps.db,
    gateway,
    fetchOn:
      (origin: string): Fetcher =>
      async (path, init) =>
        gateway.fetch(new Request(new URL(path, origin), init)),
  };
}

export function json(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export function form(body: URLSearchParams, headers?: RequestInit['headers']): RequestInit {
  return { method: 'POST', headers, body };
}

export function sessionCookie(response: Response, name = 'scopemcp_session'): string {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))
    ?.split(';')[0];
  if (!cookie) throw new Error(`Expected a ${name} cookie`);
  return cookie;
}

function seedHuman(db: Database, notionUserIdHash: string, now: number) {
  const owner = db
    .insert(schema.users)
    .values({ id: randomUUID(), notionUserIdHash, createdAt: now })
    .onConflictDoUpdate({ target: schema.users.notionUserIdHash, set: { notionUserIdHash } })
    .returning({ id: schema.users.id })
    .get();
  if (!owner) throw new Error('Missing test owner');
  const token = randomToken();
  const csrfToken = randomToken();
  db.insert(schema.webUiSessions)
    .values({
      sessionHash: sha256Hex(token),
      userId: owner.id,
      csrfSecret: csrfToken,
      expiresAt: now + 7 * 24 * 60 * 60 * 1000,
    })
    .run();
  return { cookie: `scopemcp_session=${token}`, csrfToken, id: owner.id };
}

export function setupAdmin({ db }: { db: Database }, now = Date.now()) {
  return seedHuman(db, accountKeyHash(MOCK_NOTION_PERSON_ID), now);
}

export async function beginNotionSignIn(
  fetch: Fetcher,
  mock: MockNotionUpstream,
  {
    setupCode,
    next,
    mockFetch = mock.fetch,
  }: {
    setupCode?: string;
    next?: string;
    mockFetch?: typeof mock.fetch;
  } = {},
) {
  const response = await fetch(
    setupCode === undefined ? '/api/sign-in' : '/api/setup',
    json({ setupCode, next }),
  );
  expect(response.status).toBe(200);
  const { authorizationUrl } = (await response.json()) as { authorizationUrl: string };
  const redirect = await mockFetch(authorizationUrl, { redirect: 'manual' });
  expect(redirect.status).toBe(302);
  const callback = new URL(redirect.headers.get('Location') ?? '');
  return {
    path: callback.pathname + callback.search,
    binding: sessionCookie(response, 'scopemcp_signin'),
  };
}

export async function signInWithNotion(
  fetch: Fetcher,
  mock: MockNotionUpstream,
  options?: Parameters<typeof beginNotionSignIn>[2],
) {
  const { path, binding } = await beginNotionSignIn(fetch, mock, options);
  const response = await fetch(path, { headers: { Cookie: binding } });
  expect(response.status).toBe(302);
  const cookie = sessionCookie(response);
  const session = await fetch('/api/session', { headers: { Cookie: cookie } });
  expect(session.status).toBe(200);
  const { csrfToken } = (await session.json()) as { csrfToken: string };
  return { cookie, csrfToken, response };
}

export async function registerClient(
  fetch: Fetcher,
  redirectUri = REDIRECT_URI,
  metadata: Record<string, unknown> = {},
) {
  const response = await fetch('/register', json({ redirect_uris: [redirectUri], ...metadata }));
  expect(response.status).toBe(201);
  const registration = (await response.json()) as {
    client_id: string;
    client_secret?: string;
  };
  return {
    clientId: registration.client_id,
    redirectUri,
    clientSecret: registration.client_secret,
  };
}

export function pkce() {
  const verifier = randomToken(48);
  return { verifier, challenge: pkceChallengeS256(verifier) };
}

export function authorizeQuery(
  client: { clientId: string; redirectUri: string },
  keys: ReturnType<typeof pkce>,
  overrides: Record<string, string> = {},
) {
  return new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    response_type: 'code',
    code_challenge: keys.challenge,
    code_challenge_method: 'S256',
    resource: `${BASE}/mcp`,
    state: 'test-state',
    ...overrides,
  });
}

export async function approve(fetch: Fetcher, admin: Human, params: URLSearchParams) {
  const body = new URLSearchParams(params);
  body.set('action', 'approve');
  body.set('csrf_token', admin.csrfToken);
  const response = await fetch('/authorize/approve', form(body, { Cookie: admin.cookie }));
  expect(response.status).toBe(302);
  const target = new URL(response.headers.get('Location') ?? '');
  expect(target.searchParams.get('state')).toBe(params.get('state'));
  expect(target.searchParams.get('iss')).toBe(BASE);
  const code = target.searchParams.get('code');
  if (!code) throw new Error('Expected an authorization code');
  return code;
}

export function exchangeCode(
  fetch: Fetcher,
  client: { clientId: string; redirectUri: string },
  code: string,
  verifier: string,
  overrides: Record<string, string> = {},
) {
  return fetch(
    '/token',
    form(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.clientId,
        redirect_uri: client.redirectUri,
        code,
        code_verifier: verifier,
        ...overrides,
      }),
    ),
  );
}

export type Tokens = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  scope: string;
};

export async function obtainTokens(fetch: Fetcher, admin: Human) {
  return tokensFor(fetch, admin, `${BASE}/mcp`);
}

export async function tokensFor(
  fetch: Fetcher,
  human: Human,
  resource: string | null,
  registered?: Awaited<ReturnType<typeof registerClient>>,
) {
  const client = registered ?? (await registerClient(fetch));
  const keys = pkce();
  const params = authorizeQuery(client, keys);
  if (resource === null) params.delete('resource');
  else params.set('resource', resource);
  const code = await approve(fetch, human, params);
  const response = await exchangeCode(fetch, client, code, keys.verifier);
  expect(response.status).toBe(200);
  return { client, admin: human, tokens: (await response.json()) as Tokens };
}

export function mcp(
  fetch: Fetcher,
  token: string,
  body: unknown,
  headers?: RequestInit['headers'],
) {
  return mcpAt(fetch, '/mcp', token, body, headers);
}

export function mcpAt(
  fetch: Fetcher,
  path: string,
  token: string,
  body: unknown,
  headers?: RequestInit['headers'],
) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set('Content-Type', 'application/json');
  requestHeaders.set('Authorization', `Bearer ${token}`);
  return fetch(path, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) });
}

type TestApp = ReturnType<typeof makeApp>;
type Human = Pick<ReturnType<typeof setupAdmin>, 'cookie' | 'csrfToken'>;
type MockNotion = MockNotionUpstream;

export function loginOtherHuman(app: TestApp) {
  return seedHuman(app.db, accountKeyHash('other-test-person'), Date.now());
}

export function seedNotion(app: Omit<TestApp, 'sessionCaps'>, mock: MockNotion, now: number) {
  const user = app.db.select().from(schema.users).get();
  if (!user) throw new Error('Missing admin');
  const seeded = mock.issueTokens('seed');
  app.upstream.vault.saveCredentials(
    user.id,
    'notion',
    {
      accessToken: seeded.access_token,
      refreshToken: seeded.refresh_token,
      expiresAt: now - 1,
      scope: null,
      mcpEndpoint: mock.mcpUrl,
      resource: mock.mcpUrl,
      tokenEndpoint: `${mock.url}/token`,
      client: { clientId: 'seed', clientSecret: null, authMethod: 'none' },
    },
    now,
  );
  return { seeded, userId: user.id };
}

export function human(
  h?: Human,
  {
    method = 'POST',
    body = {},
    csrf = h?.csrfToken,
    bearer,
  }: {
    method?: 'GET' | 'POST';
    body?: object;
    csrf?: string | null;
    bearer?: string;
  } = {},
): RequestInit {
  const request = method === 'GET' ? { method } : json(body);
  const headers = new Headers(request.headers);
  if (h) headers.set('Cookie', h.cookie);
  if (csrf !== undefined && csrf !== null) headers.set('X-CSRF-Token', csrf);
  if (bearer) headers.set('Authorization', `Bearer ${bearer}`);
  return { ...request, headers };
}

export async function conversationCall(
  fetch: Fetcher,
  token: string,
  conversation: string | undefined,
  name: string,
  args: unknown = {},
  metaKey = 'com.anthropic/session',
) {
  const response = await mcp(fetch, token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      ...(conversation === undefined ? {} : { _meta: { [metaKey]: conversation } }),
    },
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  const { result } = JSON.parse(text) as {
    result: {
      content: { type: string; text: string }[];
      structuredContent?: {
        error?: string;
        setupUrl?: string;
        requestId?: string;
        approvalUrl?: string;
      };
      isError: boolean;
    };
  };
  return { result, text };
}

export async function bindConversation(
  fetch: Fetcher,
  token: string,
  admin: Human,
  conversation: string,
  selector: Record<string, unknown>,
  metaKey = 'com.anthropic/session',
) {
  const { result } = await conversationCall(fetch, token, conversation, 'scope_setup', {}, metaKey);
  expect(result.isError).toBe(false);
  const setupUrl = result.structuredContent?.setupUrl;
  if (!setupUrl) throw new Error('Missing bind URL');
  const ticket = new URL(setupUrl).searchParams.get('ticket');
  const response = await fetch(
    '/api/bind',
    human(admin, { body: { ticket, adapterId: 'notion', rules: [{ selector }] } }),
  );
  expect(response.status).toBe(200);
  return ticket;
}

export async function expectNotionToolAnnotations(fetch: Fetcher, token: string) {
  const response = await mcp(fetch, token, TOOLS_LIST);
  expect(response.status).toBe(200);
  const { result } = (await response.json()) as {
    result: { tools: { name: string; annotations: Record<string, boolean> }[] };
  };
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const scopeChange = { ...read, readOnlyHint: false };
  expect(result.tools).toHaveLength(6);
  expect(
    Object.fromEntries(result.tools.map(({ name, annotations }) => [name, annotations])),
  ).toEqual({
    scope_status: read,
    scope_setup: scopeChange,
    scope_request_expansion: scopeChange,
    notion_search: read,
    notion_fetch: read,
    notion_query_database: read,
  });
}

type MockGoogle = Awaited<
  ReturnType<
    typeof import('../../../packages/core/test/support/mock-google-upstream.js').startMockGoogleUpstream
  >
>;
const GOOGLE_HOSTS = new Set([
  'accounts.google.com',
  'oauth2.googleapis.com',
  'www.googleapis.com',
  'drivemcp.googleapis.com',
]);

/** One Drive MCP tools/call seen by the dispatcher. */
export type DriveCall = { name: string; args: Record<string, unknown> };

/**
 * Routes upstream fetches to in-process Notion and Google mocks only. Every attempt is recorded
 * at the fetch boundary, including requests a mock would reject, so zero-traffic assertions
 * cannot be bypassed. `gate` can hold a Drive tool call before it is sent ('before') or before
 * its response is returned ('after'), for deterministic mid-call race tests.
 */
export function upstreamDispatcher(mocks: { notion?: MockNotion; google?: MockGoogle }) {
  const attempts: { service: 'google' | 'notion' | 'other'; url: string }[] = [];
  const dispatcher = {
    attempts,
    googleAttempts: () => attempts.filter(({ service }) => service === 'google').length,
    gate: null as null | ((call: DriveCall, phase: 'before' | 'after') => Promise<void> | void),
    /** Holds a Notion MCP response before it is returned. */
    notionGate: null as null | ((init?: RequestInit) => Promise<void> | void),
    /** Returns a synthesized Drive tool result for a call, or undefined to use the mock. */
    driveResult: null as null | ((call: DriveCall) => unknown),
    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const url = input instanceof Request ? input.url : String(input);
      const parsed = URL.parse(url);
      const google =
        (parsed !== null && GOOGLE_HOSTS.has(parsed.hostname)) ||
        (mocks.google !== undefined && url.startsWith(`${mocks.google.url}/`));
      const notion = !google && mocks.notion !== undefined && url.startsWith(mocks.notion.url);
      attempts.push({ service: google ? 'google' : notion ? 'notion' : 'other', url });
      if (google && mocks.google) {
        let call: DriveCall | null = null;
        let id: unknown;
        if (typeof init?.body === 'string') {
          try {
            const rpc = JSON.parse(init.body) as {
              id?: unknown;
              method?: string;
              params?: { name?: string; arguments?: Record<string, unknown> };
            };
            if (rpc.method === 'tools/call') {
              call = { name: String(rpc.params?.name), args: rpc.params?.arguments ?? {} };
              id = rpc.id;
            }
          } catch {
            // Not JSON-RPC.
          }
        }
        if (call) await dispatcher.gate?.(call, 'before');
        const synthesized = call ? dispatcher.driveResult?.(call) : undefined;
        if (synthesized !== undefined)
          return Response.json({ jsonrpc: '2.0', id, result: synthesized });
        const response = await mocks.google.fetch(input, init);
        if (call) await dispatcher.gate?.(call, 'after');
        return response;
      }
      if (notion && mocks.notion) {
        const response = await mocks.notion.fetch(input, init);
        await dispatcher.notionGate?.(init);
        return response;
      }
      throw new TypeError(`Refused non-mock upstream request to ${url}`);
    },
  };
  return dispatcher;
}

/** Google OAuth client configuration matching a mock Google upstream. */
export function googleConfig(mock: MockGoogle, cloudProject?: string): GoogleConfig {
  return {
    clientId: mock.clientId,
    clientSecret: mock.clientSecret,
    ...(cloudProject !== undefined && { cloudProject }),
  };
}

/** Runs connect, the mock Google consent and the callback. Returns the callback redirect. */
export async function connectDrive(
  fetch: Fetcher,
  h: Human,
  mock: MockGoogle,
  subject?: string,
): Promise<string | null> {
  if (subject !== undefined) mock.subject = subject;
  const begin = await fetch('/api/adapters/gdrive/connect', human(h));
  expect(begin.status).toBe(200);
  const { authorizationUrl } = (await begin.json()) as { authorizationUrl: string };
  const { code, state } = await mock.authorize(authorizationUrl);
  const callback = await fetch(
    `/api/adapters/gdrive/callback?${new URLSearchParams({ code, state })}`,
    { headers: { Cookie: h.cookie } },
  );
  expect(callback.status).toBe(302);
  return callback.headers.get('Location');
}

/** A deterministic promise barrier. */
export function barrier() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Issues a bind ticket for a host conversation through scope_setup. */
export async function bindTicket(
  fetch: Fetcher,
  token: string,
  conversation: string,
  metaKey = 'com.anthropic/session',
): Promise<string> {
  const { result } = await conversationCall(fetch, token, conversation, 'scope_setup', {}, metaKey);
  const setupUrl = result.structuredContent?.setupUrl;
  if (!setupUrl) throw new Error('Missing bind URL');
  const ticket = new URL(setupUrl).searchParams.get('ticket');
  if (!ticket) throw new Error('Missing bind ticket');
  return ticket;
}
