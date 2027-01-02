import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { notionAdapter } from '@scopemcp/adapter-notion';
import { schema } from '@scopemcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scopeRule } from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import {
  createLegacyDatabase,
  readOwnedRows,
} from '../../../packages/core/test/support/legacy-database.js';
import {
  LEGACY_USER_ID,
  LEGACY_WEB_TOKEN,
} from '../../../packages/core/test/support/legacy-owner-fixture.js';
import {
  MOCK_NOTION_PERSON_ID,
  type MockNotionUpstream,
  startMockNotionUpstream,
} from '../../../packages/core/test/support/mock-notion-upstream.js';
import { sha256Hex } from '../src/security.js';
import {
  authorizeQuery,
  BASE,
  barrier,
  beginNotionSignIn,
  bindConversation,
  conversationCall,
  human,
  json,
  makeApp,
  makeOriginPinningApp,
  obtainTokens,
  pkce,
  registerClient,
  sessionCookie,
  setupAdmin,
  signInWithNotion,
  TEST_SETUP_CODE,
} from './helpers.js';

const setup = { setupCode: TEST_SETUP_CODE };
const ownerHash = sha256Hex(MOCK_NOTION_PERSON_ID);
const otherId = '0f304939-746f-426b-b21d-9e0474f9d5b2';
let app: ReturnType<typeof makeApp>;
let mock: MockNotionUpstream;

function make(dbPath?: string) {
  return makeApp({ ...setup, dbPath, notionMcpUrl: mock.mcpUrl, fetch: mock.fetch });
}

beforeEach(async () => {
  mock = await startMockNotionUpstream({ http: false });
  app = make();
});
afterEach(async () => {
  app.db.$client.close();
  await mock.close();
});

function finish(path: string, binding?: string) {
  return app.fetch(path, { headers: binding ? { Cookie: binding } : undefined });
}

it('proves a Notion person and stores only the normalized hash and encrypted credential', async () => {
  mock.self = {
    type: 'person',
    id: MOCK_NOTION_PERSON_ID.replaceAll('-', '').toUpperCase(),
    email: 'private@example.com',
  };
  expect((await app.fetch('/api/sign-in', json({}))).status).toBe(409);
  expect((await app.fetch('/api/setup', json({ setupCode: 'wrong' }))).status).toBe(403);
  const admin = await signInWithNotion(app.fetch, mock, setup);
  const user = app.db.select().from(schema.users).get();
  expect(user).toMatchObject({ email: null, passwordHash: null, notionUserIdHash: ownerHash });
  expect(
    admin.response.headers.getSetCookie().find((cookie) => cookie.startsWith('scopemcp_session=')),
  ).toMatch(/Path=\/;.*HttpOnly;.*SameSite=Lax/);
  expect(await (await app.fetch('/api/session', human(admin, { method: 'GET' }))).json()).toEqual({
    user: { id: user?.id, label: 'Signed in with Notion' },
    csrfToken: admin.csrfToken,
  });
  const webSession = app.db.select().from(schema.webUiSessions).get();
  expect(webSession?.sessionHash).toBe(sha256Hex(admin.cookie.split('=')[1] ?? ''));
  const stored = app.db.select().from(schema.upstreamCredentials).get();
  expect(stored).toMatchObject({ userId: user?.id, adapterId: 'notion', status: 'active' });
  expect(JSON.stringify(stored)).not.toContain(mock.lastTokens?.access_token);
  expect(JSON.stringify(stored)).not.toContain(MOCK_NOTION_PERSON_ID);
  expect(
    await (await app.fetch('/api/status', human(admin, { method: 'GET' }))).json(),
  ).toMatchObject({
    adapters: expect.arrayContaining([expect.objectContaining({ id: 'notion', status: 'active' })]),
  });
  expect(mock.counts.getSelf).toBe(1);
  expect(notionAdapter.manifest.upstreamAllowlist).not.toContain('notion-get-self');
  expect(await app.db.$count(schema.setupCodeFailures)).toBe(0);
});

it.each([
  ['http_500', 502],
  ['is_error', 502],
  ['unknown_tool', 502],
  ['bot', 403],
  ['invalid id', 403],
  ['missing user', 403],
] as const)(
  'does not persist an owner or credential when notion-get-self returns %s',
  async (failure, status) => {
    const { path, binding } = await beginNotionSignIn(app.fetch, mock, setup);
    if (failure === 'bot') mock.self = { type: 'bot', id: MOCK_NOTION_PERSON_ID };
    else if (failure === 'invalid id') mock.self = { type: 'person', id: 'not-a-uuid' };
    else if (failure === 'missing user') mock.self = undefined;
    else mock.selfFailure = failure;
    const response = await finish(path, binding);
    expect(response.status).toBe(status);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.getSetCookie().join()).not.toContain('scopemcp_session=');
    expect(await app.db.$count(schema.users)).toBe(0);
    expect(await app.db.$count(schema.upstreamCredentials)).toBe(0);
    expect(await app.db.$count(schema.webUiSessions)).toBe(0);
  },
);

it('binds sign-in to the initiating browser and atomically consumes the callback once', async () => {
  const { path, binding } = await beginNotionSignIn(app.fetch, mock, setup);
  expect((await finish(path)).status).toBe(400);
  expect((await finish(path, 'scopemcp_signin=wrong')).status).toBe(400);
  expect(await app.db.$count(schema.users)).toBe(0);
  expect(await app.db.$count(schema.upstreamCredentials)).toBe(0);
  expect(mock.counts.codeExchange).toBe(0);
  const callbacks = await Promise.all([finish(path, binding), finish(path, binding)]);
  expect(callbacks.map(({ status }) => status).sort()).toEqual([302, 400]);
  expect(mock.counts.codeExchange).toBe(1);
  expect(await app.db.$count(schema.webUiSessions)).toBe(1);
});

it('allows only one Notion identity to claim a fresh installation', async () => {
  const first = await beginNotionSignIn(app.fetch, mock, setup);
  const second = await beginNotionSignIn(app.fetch, mock, setup);
  expect((await finish(first.path, first.binding)).status).toBe(302);
  const before = app.db.select().from(schema.upstreamCredentials).all();
  mock.self = { type: 'person', id: otherId };
  expect((await finish(second.path, second.binding)).status).toBe(403);
  expect(await app.db.$count(schema.users)).toBe(1);
  expect(app.db.select().from(schema.upstreamCredentials).all()).toEqual(before);
});

it('refreshes a same-person credential and rejects a different person', async () => {
  const first = await signInWithNotion(app.fetch, mock, setup);
  const initial = app.db.select().from(schema.upstreamCredentials).get();
  const again = await signInWithNotion(app.fetch, mock);
  expect(again.cookie).not.toBe(first.cookie);
  const current = app.db.select().from(schema.upstreamCredentials).get();
  expect(current?.encryptedBlob).not.toBe(initial?.encryptedBlob);

  mock.self = { type: 'person', id: otherId };
  const { path, binding } = await beginNotionSignIn(app.fetch, mock);
  const different = await finish(path, binding);
  expect(different.status).toBe(403);
  expect(different.headers.getSetCookie().join()).not.toContain('scopemcp_session=');
  expect(app.db.select().from(schema.upstreamCredentials).get()).toEqual(current);
  expect(await app.db.$count(schema.webUiSessions)).toBe(2);
});

it('returns to the exact MCP OAuth authorization request and renders consent', async () => {
  await signInWithNotion(app.fetch, mock, setup);
  const connector = await registerClient(app.fetch);
  const query = authorizeQuery(connector, pkce(), { state: 'encoded + example' });
  const next = `/authorize?${query.toString().replaceAll('+', '%20')}`;
  const consent = await app.fetch(next);
  expect(consent.status).toBe(401);
  const page = await consent.text();
  expect(page).toContain('Sign in with Notion');
  expect(page).toContain(`/ui/login?next=${encodeURIComponent(next)}`);
  const login = await signInWithNotion(app.fetch, mock, { next });
  expect(login.response.headers.get('Location')).toBe(next);
  const resumed = await app.fetch(next, { headers: { Cookie: login.cookie } });
  expect(resumed.status).toBe(200);
  expect(await resumed.text()).toContain('Approve ScopeMCP connection');
});

it.each(['https://evil.example', '//evil.example', '/\\evil.example', '/api/x', '/u\ni/'])(
  'uses the dashboard for unsafe next value %j',
  async (next) => {
    const { response } = await signInWithNotion(app.fetch, mock, { ...setup, next });
    expect(response.headers.get('Location')).toBe('/ui/');
  },
);

it('links a 0002 password-only owner in place and invalidates old web sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scopemcp-legacy-link-'));
  try {
    const path = join(dir, 'legacy.db');
    const before = createLegacyDatabase(path);
    const pinned = makeOriginPinningApp({
      ...setup,
      dbPath: path,
      notionMcpUrl: mock.mcpUrl,
      fetch: mock.fetch,
    });
    const upgraded = { db: pinned.db, fetch: pinned.fetchOn(BASE) };
    try {
      const oldCookie = `scopemcp_session=${LEGACY_WEB_TOKEN}`;
      const session = () => upgraded.fetch('/api/session', { headers: { Cookie: oldCookie } });
      expect((await session()).status).toBe(401);
      expect(
        (
          await upgraded.fetch(
            '/api/login',
            json({ email: 'legacy@example.com', password: 'legacy' }),
          )
        ).status,
      ).toBe(404);
      expect(await (await upgraded.fetch('/api/setup')).json()).toEqual({
        required: true,
        link: true,
        setupCodeConfigured: true,
      });
      const admin = await signInWithNotion(upgraded.fetch, mock, setup);
      expect(admin.cookie).not.toBe(oldCookie);
      expect(upgraded.db.select().from(schema.instanceSettings).all()).toEqual([
        { id: 1, publicOrigin: BASE, pinnedAt: expect.any(Number) },
      ]);
      expect(sessionCookie(admin.response)).toBe(admin.cookie);
      expect((await session()).status).toBe(401);
      expect(upgraded.db.select().from(schema.users).all()).toEqual([
        expect.objectContaining({
          id: LEGACY_USER_ID,
          email: null,
          passwordHash: null,
          notionUserIdHash: ownerHash,
        }),
      ]);
      const after = readOwnedRows(upgraded.db.$client);
      expect(after.web_ui_sessions).toEqual([expect.objectContaining({ user_id: LEGACY_USER_ID })]);
      expect(after.web_ui_sessions).not.toEqual(before.web_ui_sessions);
      expect(after.upstream_credentials).toEqual(
        expect.arrayContaining(before.upstream_credentials ?? []),
      );
      expect(after.upstream_credentials).toHaveLength(2);
      for (const table of Object.keys(before)) {
        if (table !== 'web_ui_sessions' && table !== 'upstream_credentials') {
          expect(after[table], table).toEqual(before[table]);
        }
      }
      expect(upgraded.db.$client.pragma('foreign_key_check')).toEqual([]);
    } finally {
      upgraded.db.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('origin pinning without PUBLIC_BASE_URL', () => {
  const otherOrigin = 'https://other.example';

  function makePinned(fetch: typeof globalThis.fetch = mock.fetch) {
    return makeOriginPinningApp({ ...setup, notionMcpUrl: mock.mcpUrl, fetch });
  }

  it('blocks protocol routes before setup and only pins after a successful HTTPS or loopback setup', async () => {
    const { db, fetchOn } = makePinned();
    try {
      for (const [path, method] of [
        ['/.well-known/oauth-authorization-server', 'GET'],
        ['/.well-known/oauth-protected-resource/mcp', 'GET'],
        ['/authorize', 'GET'],
        ['/authorize', 'POST'],
        ['/register', 'POST'],
        ['/token', 'POST'],
        ['/mcp', 'POST'],
        ['/mcp/p/test-profile', 'POST'],
      ] as const) {
        const response = await fetchOn(BASE)(path, { method });
        expect(response.status, path).toBe(503);
        expect(response.headers.has('WWW-Authenticate')).toBe(false);
        const body = await response.text();
        expect(body).not.toContain(BASE);
        expect(JSON.parse(body)).toMatchObject({ error: 'setup_required' });
      }
      const insecure = await fetchOn('http://scopemcp.example.net')('/api/setup', json(setup));
      expect(insecure.status).toBe(503);
      expect(await insecure.json()).toMatchObject({ error: 'https_required' });
      expect(db.select().from(schema.instanceSettings).all()).toEqual([]);

      const wrongOrigin = await beginNotionSignIn(fetchOn(BASE), mock, setup);
      const mismatched = await fetchOn(otherOrigin)(wrongOrigin.path, {
        headers: { Cookie: wrongOrigin.binding },
      });
      expect(mismatched.status).toBe(400);
      expect(mock.counts.codeExchange).toBe(0);
      expect(db.select().from(schema.instanceSettings).all()).toEqual([]);

      const failed = await beginNotionSignIn(fetchOn(BASE), mock, setup);
      mock.self = { type: 'bot', id: MOCK_NOTION_PERSON_ID };
      expect(
        (await fetchOn(BASE)(failed.path, { headers: { Cookie: failed.binding } })).status,
      ).toBe(403);
      expect(db.select().from(schema.instanceSettings).all()).toEqual([]);
    } finally {
      db.$client.close();
    }
  });

  it('uses the pinned origin for OAuth, bind, approval and Notion sign-in URLs on another origin', async () => {
    const { db, fetchOn } = makePinned();
    try {
      const admin = await signInWithNotion(fetchOn(BASE), mock, setup);
      const pin = [{ id: 1, publicOrigin: BASE, pinnedAt: expect.any(Number) }];
      expect(db.select().from(schema.instanceSettings).all()).toEqual(pin);
      const fetch = fetchOn(otherOrigin);
      expect(await (await fetch('/.well-known/oauth-authorization-server')).json()).toMatchObject({
        issuer: BASE,
      });
      expect(await (await fetch('/.well-known/oauth-protected-resource/mcp')).json()).toMatchObject(
        {
          resource: `${BASE}/mcp`,
        },
      );
      const {
        tokens: { access_token: token },
      } = await obtainTokens(fetch, admin);
      const conversation = 'v1.origin-pin';
      const bind = await conversationCall(fetch, token, conversation, 'scope_setup');
      expect(bind.text).toContain(`${BASE}/ui/bind?ticket=`);
      expect(bind.text).not.toContain(otherOrigin);
      await bindConversation(
        fetch,
        token,
        admin,
        conversation,
        scopeRule(MOCK_NOTION_PERSON_ID, false).selector,
      );
      const approval = await conversationCall(
        fetch,
        token,
        conversation,
        'scope_request_expansion',
        {
          adapterId: 'notion',
          selector: scopeRule(otherId, false).selector,
          reason: 'Read another test page',
        },
      );
      expect(
        approval.result.structuredContent?.approvalUrl?.startsWith(`${BASE}/ui/approvals/`),
      ).toBe(true);
      const signIn = await fetch('/api/sign-in', json({}));
      const { authorizationUrl } = (await signIn.json()) as { authorizationUrl: string };
      expect(new URL(authorizationUrl).searchParams.get('redirect_uri')).toBe(
        `${BASE}/api/auth/notion/callback`,
      );
      expect(db.select().from(schema.instanceSettings).all()).toEqual(pin);
    } finally {
      db.$client.close();
    }
  });

  it('keeps the winning origin when a pending callback on another origin finishes later', async () => {
    const exchangeStarted = barrier();
    const releaseExchange = barrier();
    let pauseNextExchange = true;
    const { db, fetchOn } = makePinned(async (input, init) => {
      const request = new Request(input, init);
      if (pauseNextExchange && new URL(request.url).pathname === '/token') {
        pauseNextExchange = false;
        exchangeStarted.release();
        await releaseExchange.promise;
      }
      return mock.fetch(request);
    });
    let slow: Promise<Response> | undefined;
    try {
      const first = await beginNotionSignIn(fetchOn(BASE), mock, setup);
      const second = await beginNotionSignIn(fetchOn(otherOrigin), mock, setup);
      slow = fetchOn(BASE)(first.path, { headers: { Cookie: first.binding } });
      await Promise.race([
        exchangeStarted.promise,
        slow.then(() => {
          throw new Error('Expected pending token exchange');
        }),
      ]);
      expect(
        (await fetchOn(otherOrigin)(second.path, { headers: { Cookie: second.binding } })).status,
      ).toBe(302);
      const pin = db.select().from(schema.instanceSettings).all();
      const credentials = db.select().from(schema.upstreamCredentials).all();
      expect(pin).toEqual([{ id: 1, publicOrigin: otherOrigin, pinnedAt: expect.any(Number) }]);
      releaseExchange.release();
      expect((await slow).status).toBe(409);
      expect(db.select().from(schema.instanceSettings).all()).toEqual(pin);
      expect(db.select().from(schema.upstreamCredentials).all()).toEqual(credentials);
      expect(await db.$count(schema.webUiSessions)).toBe(1);
    } finally {
      releaseExchange.release();
      await slow;
      db.$client.close();
    }
  });

  it('rolls back the pin, owner and credential if saving the first session fails', async () => {
    const { db, fetchOn } = makePinned();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      db.$client.exec(`CREATE TRIGGER reject_first_session BEFORE INSERT ON web_ui_sessions
        BEGIN SELECT RAISE(ABORT, 'test session failure'); END`);
      const fetch = fetchOn(otherOrigin);
      const { path, binding } = await beginNotionSignIn(fetch, mock, setup);
      expect((await fetch(path, { headers: { Cookie: binding } })).status).toBe(500);
      expect(await db.$count(schema.instanceSettings)).toBe(0);
      expect(await db.$count(schema.users)).toBe(0);
      expect(await db.$count(schema.upstreamCredentials)).toBe(0);
    } finally {
      log.mockRestore();
      db.$client.close();
    }
  });

  it('fails closed when a linked owner has no pin or explicit override', async () => {
    const { db, fetchOn } = makePinned();
    try {
      setupAdmin({ db });
      const fetch = fetchOn(BASE);
      for (const path of [
        '/healthz',
        '/api/setup',
        '/.well-known/oauth-authorization-server',
        '/mcp',
      ]) {
        const response = await fetch(path);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({
          error: 'server_misconfigured',
          message: expect.stringContaining('PUBLIC_BASE_URL'),
        });
      }
      const ui = await fetch('/ui/');
      expect(ui.status).toBe(503);
      expect(ui.headers.get('Content-Type')).toContain('text/html');
    } finally {
      db.$client.close();
    }
  });
});
