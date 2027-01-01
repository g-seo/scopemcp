import { schema } from '@scopemcp/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  approve,
  authorizeQuery,
  BASE,
  exchangeCode,
  form,
  json,
  makeApp,
  mcp,
  obtainTokens,
  pkce,
  registerClient,
  setupAdmin,
  TOOLS_LIST,
  type Tokens,
} from './helpers.js';

describe('OAuth server', () => {
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    app = makeApp();
  });
  afterEach(() => app.db.$client.close());

  it.each([
    'https://evil.example/cb',
    'http://claude.ai/cb',
    'https://sub.claude.ai/cb',
    'https://claude.ai.evil.com/cb',
    'https://user@claude.ai/cb',
    'javascript:alert(1)',
    'ftp://localhost/cb',
    'https://claude.ai/cb#',
    'http://127.1/cb',
    'https://claude.ai:443@evil.example/cb',
  ])('rejects DCR for %s', async (uri) => {
    const response = await app.fetch('/register', json({ redirect_uris: [uri] }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_redirect_uri' });
    expect(await app.db.$count(schema.oauthClients)).toBe(0);
  });

  it.each([
    'https://claude.ai/api/mcp/auth_callback',
    'https://chatgpt.com/cb',
    'https://chat.openai.com/cb',
    'http://localhost:6274/cb',
    'http://127.0.0.1:33418/cb',
    'https://localhost/cb',
  ])('allows DCR for %s', async (uri) => {
    await registerClient(app.fetch, uri);
  });

  it.each([
    { grant_types: ['client_credentials'] },
    { response_types: ['token'] },
    { token_endpoint_auth_method: 'private_key_jwt' },
    { token_endpoint_auth_method: 'client_secret_jwt' },
    { token_endpoint_auth_method: 7 },
  ])('rejects unsupported client metadata %j', async (metadata) => {
    const response = await app.fetch(
      '/register',
      json({ redirect_uris: ['https://claude.ai/cb'], ...metadata }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_client_metadata' });
    expect(await app.db.$count(schema.oauthClients)).toBe(0);
  });

  it('rejects a secret for a public client without consuming its code', async () => {
    const admin = await setupAdmin(app);
    const client = await registerClient(app.fetch);
    const keys = pkce();
    const code = await approve(app.fetch, admin, authorizeQuery(client, keys));
    const rejected = await exchangeCode(app.fetch, client, code, keys.verifier, {
      client_secret: 'unexpected',
    });
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: 'invalid_client' });
    expect((await exchangeCode(app.fetch, client, code, keys.verifier)).status).toBe(200);
  });

  it.each([
    ['redirect_uri', 'https://evil.example/cb'],
    ['redirect_uri', 'http://localhost/other'],
    ['code_challenge', null],
    ['code_challenge_method', 'plain'],
    ['code_challenge_method', null],
    ['resource', 'https://evil.example/mcp'],
  ] as const)('rejects invalid authorization parameter %s=%s at both steps', async (key, value) => {
    const admin = await setupAdmin(app);
    const client = await registerClient(app.fetch);
    const params = authorizeQuery(client, pkce());
    if (value === null) params.delete(key);
    else params.set(key, value);

    const headers = { Cookie: admin.cookie };
    const request = await app.fetch(`/authorize?${params}`, { headers });
    expect(request.status).toBe(400);
    expect(request.headers.has('Location')).toBe(false);
    params.set('action', 'approve');
    params.set('csrf_token', admin.csrfToken);
    const approval = await app.fetch('/authorize/approve', form(params, headers));
    expect(approval.status).toBe(400);
    expect(approval.headers.has('Location')).toBe(false);
    expect(await app.db.$count(schema.oauthAuthorizationCodes)).toBe(0);
  });

  it('preserves the consent request when a new owner needs to set up ScopeMCP', async () => {
    const registered = await registerClient(app.fetch);
    const original = `/authorize?${authorizeQuery(registered, pkce())}`;
    const consent = await app.fetch(original);
    expect(consent.status).toBe(401);
    const page = await consent.text();
    expect(page).toContain('Set up ScopeMCP to approve the connection.');
    expect(page).toContain(`/ui/setup?next=${encodeURIComponent(original)}`);
  });

  it('requires a Human Cookie for consent and approval', async () => {
    const { client, admin, tokens } = await obtainTokens(app.fetch, setupAdmin(app));
    const initialCodes = await app.db.$count(schema.oauthAuthorizationCodes);
    const params = authorizeQuery(client, pkce());
    const original = `/authorize?${params}`;
    const approval = new URLSearchParams(params);
    approval.set('action', 'approve');
    approval.set('csrf_token', admin.csrfToken);
    for (const headers of [undefined, { Authorization: `Bearer ${tokens.access_token}` }]) {
      const consent = await app.fetch(original, { headers });
      expect(consent.status).toBe(401);
      const page = await consent.text();
      expect(page).toContain('<html lang="en">');
      expect(page).toContain('Sign in to approve the connection.');
      expect(page).toContain('Sign in with Notion');
      expect(page).toContain(`/ui/login?next=${encodeURIComponent(original)}`);
      expect((await app.fetch('/authorize/approve', form(approval, headers))).status).toBe(401);
    }
    expect(await app.db.$count(schema.oauthAuthorizationCodes)).toBe(initialCodes);
    expect(await app.db.$count(schema.oauthTokens)).toBe(2);
  });

  it('rejects missing and forged consent CSRF tokens', async () => {
    const admin = await setupAdmin(app);
    const client = await registerClient(app.fetch);
    const params = authorizeQuery(client, pkce(), { action: 'approve' });
    for (const csrfToken of [null, 'forged']) {
      if (csrfToken !== null) params.set('csrf_token', csrfToken);
      const response = await app.fetch(
        '/authorize/approve',
        form(params, { Cookie: admin.cookie }),
      );
      expect(response.status).toBe(403);
    }
    expect(await app.db.$count(schema.oauthAuthorizationCodes)).toBe(0);
  });

  it('renders escaped consent details and denies consent without issuing a code', async () => {
    const admin = await setupAdmin(app);
    const redirectUri = 'https://claude.ai/cb?keep=1';
    const registration = await app.fetch(
      '/register',
      json({
        redirect_uris: [redirectUri],
        client_name: '<script>bad</script>',
      }),
    );
    const { client_id: clientId } = (await registration.json()) as { client_id: string };
    const params = authorizeQuery({ clientId, redirectUri }, pkce());
    const headers = { Cookie: admin.cookie };
    const response = await app.fetch(`/authorize?${params}`, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    const consent = await response.text();
    expect(consent).toContain('<html lang="en">');
    expect(consent).toContain('<title>Approve ScopeMCP connection</title>');
    expect(consent).toContain('is requesting a connection to ScopeMCP.');
    expect(consent).toContain('value="approve">Approve</button>');
    expect(consent).toContain('value="deny">Deny</button>');
    expect(consent).toContain('&lt;script&gt;bad&lt;/script&gt;');
    expect(consent).not.toContain('<script>');
    expect(consent).toContain(admin.csrfToken);

    params.set('action', 'deny');
    params.set('csrf_token', admin.csrfToken);
    const denial = await app.fetch('/authorize/approve', form(params, headers));
    expect(denial.status).toBe(302);
    const callback = new URL(denial.headers.get('Location') ?? '');
    expect(Object.fromEntries(callback.searchParams)).toEqual({
      keep: '1',
      iss: BASE,
      state: 'test-state',
      error: 'access_denied',
    });
    expect(await app.db.$count(schema.oauthAuthorizationCodes)).toBe(0);
  });

  it.each([
    ['code_verifier', 'a'.repeat(43), 'invalid_grant'],
    ['redirect_uri', 'https://claude.ai/other', 'invalid_grant'],
    ['resource', 'https://evil.example/mcp', 'invalid_target'],
  ])('rejects %s at exchange and burns the code', async (parameter, value, error) => {
    if (!parameter || !value || !error) throw new Error('Invalid test case');
    const admin = await setupAdmin(app);
    const client = await registerClient(app.fetch);
    const keys = pkce();
    const code = await approve(app.fetch, admin, authorizeQuery(client, keys));
    const response = await exchangeCode(app.fetch, client, code, keys.verifier, {
      [parameter]: value,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Pragma')).toBe('no-cache');
    expect((await exchangeCode(app.fetch, client, code, keys.verifier)).status).toBe(400);
    expect(await app.db.$count(schema.oauthTokens)).toBe(0);
  });

  it('rejects expired authorization codes', async () => {
    let now = Date.now();
    app.db.$client.close();
    app = makeApp({ clock: () => now });
    const admin = await setupAdmin(app);
    const client = await registerClient(app.fetch);
    const keys = pkce();
    const code = await approve(app.fetch, admin, authorizeQuery(client, keys));
    now += 300_000;
    expect((await exchangeCode(app.fetch, client, code, keys.verifier)).status).toBe(400);
    expect(await app.db.$count(schema.oauthTokens)).toBe(0);
  });

  it('revokes the authorization code family on reuse', async () => {
    const admin = await setupAdmin(app);
    const client = await registerClient(app.fetch);
    const keys = pkce();
    const code = await approve(
      app.fetch,
      admin,
      authorizeQuery(client, keys, { resource: `${BASE}/mcp/` }),
    );
    const response = await exchangeCode(app.fetch, client, code, keys.verifier);
    expect(response.status).toBe(200);
    const tokens = (await response.json()) as Tokens;
    expect((await mcp(app.fetch, tokens.access_token, TOOLS_LIST)).status).toBe(200);
    const replay = await exchangeCode(app.fetch, client, code, keys.verifier);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: 'invalid_grant' });
    expect((await mcp(app.fetch, tokens.access_token, TOOLS_LIST)).status).toBe(401);
  });

  describe('refresh token rotation', () => {
    it('revokes both generations of access tokens and the latest refresh token on replay', async () => {
      const first = await obtainTokens(app.fetch, setupAdmin(app));
      const clientId = first.client.clientId;
      const rotate = (token: string, extra: Record<string, string> = {}) =>
        app.fetch(
          '/token',
          form(
            new URLSearchParams({
              grant_type: 'refresh_token',
              client_id: clientId,
              refresh_token: token,
              ...extra,
            }),
          ),
        );
      const wrongResource = await rotate(first.tokens.refresh_token, { resource: `${BASE}/wrong` });
      expect(wrongResource.status).toBe(400);
      expect(await wrongResource.json()).toEqual({ error: 'invalid_target' });

      const rotated = await rotate(first.tokens.refresh_token);
      expect(rotated.status).toBe(200);
      const second = (await rotated.json()) as Tokens;
      expect(second.refresh_token).not.toBe(first.tokens.refresh_token);
      expect(second.access_token).not.toBe(first.tokens.access_token);
      for (const accessToken of [first.tokens.access_token, second.access_token]) {
        expect((await mcp(app.fetch, accessToken, TOOLS_LIST)).status).toBe(200);
      }

      const replay = await rotate(first.tokens.refresh_token);
      expect(replay.status).toBe(400);
      expect(await replay.json()).toEqual({ error: 'invalid_grant' });
      for (const accessToken of [first.tokens.access_token, second.access_token]) {
        expect((await mcp(app.fetch, accessToken, TOOLS_LIST)).status).toBe(401);
      }
      expect((await rotate(second.refresh_token)).status).toBe(400);
      const rows = app.db.select().from(schema.oauthTokens).all();
      expect(rows).toHaveLength(4);
      expect(new Set(rows.map(({ familyId }) => familyId)).size).toBe(1);
      expect(rows.every(({ revokedAt }) => revokedAt !== null)).toBe(true);
    });
  });
});
