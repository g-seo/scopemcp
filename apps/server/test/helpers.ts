import { gdriveAdapter } from '@scopemcp/adapter-gdrive';
import { notionAdapter } from '@scopemcp/adapter-notion';
import {
  AdapterRegistry,
  loadVaultKeyring,
  openDatabase,
  schema,
  type VaultKeyring,
} from '@scopemcp/core';
import type { Hono } from 'hono';
import { expect } from 'vitest';
import type { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import { createApp, createSessionCaps } from '../src/app.js';
import type { GoogleConfig } from '../src/config.js';
import type { ProtocolLogger } from '../src/protocol-debug.js';
import { hashPassword, pkceChallengeS256, randomToken } from '../src/security.js';
import { createUpstreamServices } from '../src/upstream.js';

export type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;
export const BASE = 'http://127.0.0.1:3000';
export const ADMIN = { email: 'admin@example.com', password: 'correct horse battery staple' };
export const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
export const TOOLS_LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

export function appFetcher(app: Hono): Fetcher {
  return async (path, init) => app.request(path, init);
}

export function httpFetcher(baseUrl: string): Fetcher {
  return (path, init) => fetch(baseUrl + path, { ...init, redirect: 'manual' });
}

export function makeApp({
  dbPath = ':memory:',
  clock,
  approvalTtlMs,
  publicBaseUrl = BASE,
  webDist = '.',
  notionMcpUrl,
  fetch,
  vaultKeyring = loadVaultKeyring({ databasePath: dbPath }),
  transportSessionLimitPerUser,
  debugProtocol,
  protocolLogger,
  google,
  revocationTimeoutMs,
}: {
  dbPath?: string;
  google?: GoogleConfig;
  revocationTimeoutMs?: number;
  vaultKeyring?: VaultKeyring;
  clock?: () => number;
  approvalTtlMs?: number;
  publicBaseUrl?: string;
  webDist?: string;
  notionMcpUrl?: string;
  fetch?: typeof globalThis.fetch;
  transportSessionLimitPerUser?: number;
  debugProtocol?: boolean;
  protocolLogger?: ProtocolLogger;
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
  const sessionCaps = createSessionCaps();
  const app = createApp({
    db,
    publicBaseUrl,
    adapters: new AdapterRegistry([notionAdapter, gdriveAdapter]),
    webDist,
    now: clock,
    approvalTtlMs,
    notionMcpUrl,
    upstream,
    sessionCaps,
    transportSessionLimitPerUser,
    debugProtocol,
    protocolLogger,
  });
  return { db, fetch: appFetcher(app), upstream, sessionCaps };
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

export function sessionCookie(response: Response): string {
  const cookie = response.headers.getSetCookie()[0]?.split(';')[0];
  if (!cookie) throw new Error('Expected a session cookie');
  return cookie;
}

export async function setupAdmin(fetch: Fetcher) {
  const response = await fetch('/api/setup', json(ADMIN));
  expect(response.status).toBe(201);
  const cookie = sessionCookie(response);
  const session = await fetch('/api/session', { headers: { Cookie: cookie } });
  expect(session.status).toBe(200);
  const { csrfToken } = (await session.json()) as { csrfToken: string };
  return { cookie, csrfToken };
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

export async function approve(
  fetch: Fetcher,
  admin: Awaited<ReturnType<typeof setupAdmin>>,
  params: URLSearchParams,
) {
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

export async function obtainTokens(fetch: Fetcher, admin?: Awaited<ReturnType<typeof setupAdmin>>) {
  const human = admin ?? (await setupAdmin(fetch));
  return tokensFor(fetch, human, `${BASE}/mcp`);
}

export async function tokensFor(
  fetch: Fetcher,
  human: Awaited<ReturnType<typeof setupAdmin>>,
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
type Human = Awaited<ReturnType<typeof setupAdmin>>;
type MockNotion = Awaited<ReturnType<typeof startMockNotionUpstream>>;

export async function loginOtherHuman(app: TestApp) {
  const email = 'other@example.com';
  const id = 'other-test-user';
  app.db
    .insert(schema.users)
    .values({
      id,
      email,
      createdAt: Date.now(),
      passwordHash: await hashPassword(ADMIN.password),
    })
    .run();
  const response = await app.fetch('/api/login', json({ email, password: ADMIN.password }));
  expect(response.status).toBe(200);
  const cookie = sessionCookie(response);
  const session = await app.fetch('/api/session', { headers: { Cookie: cookie } });
  expect(session.status).toBe(200);
  const { csrfToken } = (await session.json()) as { csrfToken: string };
  return { cookie, csrfToken, id };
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
