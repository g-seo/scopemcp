import { schema } from '@scopemcp/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BASE, json, makeApp, obtainTokens, setupAdmin, TOOLS_LIST } from './helpers.js';

describe('control plane authentication', () => {
  let app: ReturnType<typeof makeApp>;
  let now: number;

  beforeEach(() => {
    now = Date.now();
    app = makeApp({ clock: () => now });
  });
  afterEach(() => app.db.$client.close());

  it('removes the password login endpoint', async () => {
    setupAdmin(app);
    expect(
      (
        await app.fetch(
          '/api/login',
          json({ email: 'admin@example.com', password: 'old-password' }),
        )
      ).status,
    ).toBe(404);
  });

  it('keeps Human Cookies and MCP Bearer tokens on their respective planes', async () => {
    const { tokens, admin } = await obtainTokens(app.fetch, setupAdmin(app));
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

  it('requires the session CSRF token for logout and invalidates the cookie', async () => {
    const admin = await setupAdmin(app);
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
