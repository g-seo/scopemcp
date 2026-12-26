import { schema } from '@scopemcp/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/security.js';
import {
  ADMIN,
  BASE,
  json,
  makeApp,
  obtainTokens,
  sessionCookie,
  setupAdmin,
  TOOLS_LIST,
} from './helpers.js';

describe('control plane authentication', () => {
  let app: ReturnType<typeof makeApp>;
  let now: number;

  beforeEach(() => {
    now = Date.now();
    app = makeApp({ clock: () => now });
  });
  afterEach(() => app.db.$client.close());

  it('sets up exactly one admin with a salted hash and a hashed cookie session', async () => {
    expect(await (await app.fetch('/api/setup')).json()).toEqual({ required: true });
    const response = await app.fetch('/api/setup', json(ADMIN));
    expect(response.status).toBe(201);
    const header = response.headers.get('Set-Cookie');
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Path=/');
    const cookie = sessionCookie(response);
    const token = cookie.slice(cookie.indexOf('=') + 1);
    expect(app.db.select().from(schema.webUiSessions).get()?.sessionHash).toBe(sha256Hex(token));
    expect(app.db.select().from(schema.users).get()?.passwordHash).toMatch(
      /^scrypt\$16384\$8\$1\$[\w-]{22}\$[\w-]{86}$/,
    );

    for (const headers of [undefined, { Cookie: cookie }]) {
      const retry = json({ ...ADMIN, email: 'second@example.com' });
      const requestHeaders = new Headers(retry.headers);
      if (headers) requestHeaders.set('Cookie', headers.Cookie);
      expect((await app.fetch('/api/setup', { ...retry, headers: requestHeaders })).status).toBe(
        409,
      );
    }
    expect((await app.fetch('/api/setup', { method: 'POST' })).status).toBe(409);
    expect(await app.db.$count(schema.users)).toBe(1);
    expect(await (await app.fetch('/api/setup')).json()).toEqual({ required: false });
  });

  it('allows only one concurrent initial setup', async () => {
    const responses = await Promise.all([
      app.fetch('/api/setup', json(ADMIN)),
      app.fetch('/api/setup', json({ ...ADMIN, email: 'second@example.com' })),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(await app.db.$count(schema.users)).toBe(1);
    expect(await app.db.$count(schema.webUiSessions)).toBe(1);
  });

  it('rejects non-JSON, malformed input and short passwords during setup', async () => {
    expect((await app.fetch('/api/setup', { method: 'POST', body: 'text' })).status).toBe(415);
    expect((await app.fetch('/api/setup', { ...json({}), body: '{' })).status).toBe(400);
    expect((await app.fetch('/api/setup', json({ ...ADMIN, password: 'short' }))).status).toBe(400);
    expect(await app.db.$count(schema.users)).toBe(0);
  });

  it('logs in with valid credentials and issues a fresh cookie', async () => {
    const admin = await setupAdmin(app.fetch);
    expect(
      (await app.fetch('/api/login', json({ ...ADMIN, password: 'incorrect password' }))).status,
    ).toBe(401);
    expect(
      (await app.fetch('/api/login', json({ ...ADMIN, email: 'unknown@example.com' }))).status,
    ).toBe(401);
    const response = await app.fetch(
      '/api/login',
      json({ ...ADMIN, email: ' ADMIN@EXAMPLE.COM ' }),
    );
    expect(response.status).toBe(200);
    expect(sessionCookie(response)).not.toBe(admin.cookie);
  });

  it('keeps Human Cookies and MCP Bearer tokens on their respective planes', async () => {
    const { tokens, admin } = await obtainTokens(app.fetch);
    const headers = { Authorization: `Bearer ${tokens.access_token}`, Origin: 'https://claude.ai' };
    for (const [method, path] of [
      ['GET', '/api/session'],
      ['GET', '/api/status'],
      ['POST', '/api/logout'],
    ] as const) {
      const response = await app.fetch(path, { method, headers });
      expect(response.status).toBe(401);
      expect(response.headers.has('Access-Control-Allow-Origin')).toBe(false);
    }
    const init = json(TOOLS_LIST);
    expect(
      (await app.fetch('/mcp', { ...init, headers: { ...init.headers, Cookie: admin.cookie } }))
        .status,
    ).toBe(401);
    const status = await app.fetch('/api/status', { headers: { Cookie: admin.cookie } });
    expect(await status.json()).toEqual({
      publicBaseUrl: BASE,
      mcpUrl: `${BASE}/mcp`,
      adapters: [
        { id: 'notion', displayName: 'Notion', configured: true, status: 'not_connected' },
        { id: 'gdrive', displayName: 'Google Drive', configured: false, status: 'not_configured' },
      ],
    });
  });

  function login(input: typeof ADMIN, ip: number) {
    const request = json(input);
    const headers = new Headers(request.headers);
    headers.set('X-Forwarded-For', `203.0.113.${ip}`);
    return app.fetch('/api/login', { ...request, headers });
  }

  async function expectRateLimited(response: Response) {
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'rate_limited' });
    const retryAfter = response.headers.get('Retry-After');
    expect(retryAfter).toMatch(/^\d+$/);
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(retryAfter)).toBeLessThanOrEqual(900);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.has('Set-Cookie')).toBe(false);
  }

  it('rate limits failed logins per email without trusting X-Forwarded-For', async () => {
    await setupAdmin(app.fetch);
    const wrong = { ...ADMIN, password: 'incorrect password' };
    for (let i = 1; i <= 9; i++) expect((await login(wrong, i)).status).toBe(401);
    expect((await login(ADMIN, 10)).status).toBe(200);
    for (let i = 11; i <= 20; i++) expect((await login(wrong, i)).status).toBe(401);
    await expectRateLimited(await login({ ...ADMIN, email: ' ADMIN@EXAMPLE.COM ' }, 21));
    expect(await app.db.$count(schema.webUiSessions)).toBe(2);
    expect((await login({ ...wrong, email: 'unknown@example.com' }, 22)).status).toBe(401);
    now += 15 * 60 * 1000;
    expect((await login(ADMIN, 23)).status).toBe(200);
  });

  it('caps failed logins globally including unknown emails', { timeout: 60_000 }, async () => {
    await setupAdmin(app.fetch);
    for (let start = 0; start < 200; start += 20) {
      const responses = await Promise.all(
        Array.from({ length: 20 }, (_, index) => {
          const i = start + index + 1;
          return login({ email: `unknown${i}@example.com`, password: 'incorrect password' }, i);
        }),
      );
      expect(responses.map(({ status }) => status)).toEqual(Array(20).fill(401));
    }
    await expectRateLimited(await login(ADMIN, 201));
    await expectRateLimited(await login({ ...ADMIN, email: 'unknown201@example.com' }, 202));
    await expectRateLimited(await app.fetch('/api/login', { method: 'POST', body: 'text' }));
    expect(await app.db.$count(schema.webUiSessions)).toBe(1);
    now += 15 * 60 * 1000;
    expect((await login(ADMIN, 203)).status).toBe(200);
  });

  it('requires the session CSRF token for logout and invalidates the cookie', async () => {
    const admin = await setupAdmin(app.fetch);
    const headers = { Cookie: admin.cookie };
    expect((await app.fetch('/api/logout', { method: 'POST', headers })).status).toBe(403);
    expect(
      (
        await app.fetch('/api/logout', {
          method: 'POST',
          headers: { ...headers, 'X-CSRF-Token': 'forged' },
        })
      ).status,
    ).toBe(403);
    expect((await app.fetch('/api/session', { headers })).status).toBe(200);

    const response = await app.fetch('/api/logout', {
      method: 'POST',
      headers: { ...headers, 'X-CSRF-Token': admin.csrfToken },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
    expect((await app.fetch('/api/session', { headers })).status).toBe(401);
    expect(await app.db.$count(schema.webUiSessions)).toBe(0);
  });
});
