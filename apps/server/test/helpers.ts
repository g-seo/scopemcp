import { notionAdapter } from '@scopemcp/adapter-notion';
import { AdapterRegistry, loadVaultKeyring, openDatabase } from '@scopemcp/core';
import type { Hono } from 'hono';
import { expect } from 'vitest';
import { createApp } from '../src/app.js';
import { pkceChallengeS256, randomToken } from '../src/security.js';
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
  publicBaseUrl = BASE,
  webDist = '.',
  notionMcpUrl,
  fetch,
}: {
  dbPath?: string;
  clock?: () => number;
  publicBaseUrl?: string;
  webDist?: string;
  notionMcpUrl?: string;
  fetch?: typeof globalThis.fetch;
} = {}) {
  const db = openDatabase(dbPath);
  const vaultKeyring = loadVaultKeyring({ databasePath: dbPath });
  const upstream = createUpstreamServices({ db, vaultKeyring, now: clock, fetch });
  const app = createApp({
    db,
    publicBaseUrl,
    adapters: new AdapterRegistry([notionAdapter]),
    webDist,
    now: clock,
    notionMcpUrl,
    upstream,
  });
  return { db, fetch: appFetcher(app), upstream };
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

export async function registerClient(fetch: Fetcher, redirectUri = REDIRECT_URI) {
  const response = await fetch('/register', json({ redirect_uris: [redirectUri] }));
  expect(response.status).toBe(201);
  const { client_id: clientId } = (await response.json()) as { client_id: string };
  return { clientId, redirectUri };
}

export function pkce() {
  const verifier = randomToken(48);
  return { verifier, challenge: pkceChallengeS256(verifier) };
}

export function authorizeQuery(
  client: Awaited<ReturnType<typeof registerClient>>,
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
  client: Awaited<ReturnType<typeof registerClient>>,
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
  const client = await registerClient(fetch);
  const keys = pkce();
  const code = await approve(fetch, human, authorizeQuery(client, keys));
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
  const requestHeaders = new Headers(headers);
  requestHeaders.set('Content-Type', 'application/json');
  requestHeaders.set('Authorization', `Bearer ${token}`);
  return fetch('/mcp', { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) });
}
