import { schema } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { ACCESS_TOKEN_TTL_MS } from '../src/oauth.js';
import { sha256Hex } from '../src/security.js';
import {
  BASE,
  expectNotionToolAnnotations,
  form,
  json,
  makeApp,
  mcp,
  mcpAt,
  obtainTokens,
  setupAdmin,
  TOOLS_LIST,
  type Tokens,
  tokensFor,
} from './helpers.js';

describe('OAuth discovery and MCP authentication', () => {
  let app: ReturnType<typeof makeApp>;
  let now: number;

  beforeEach(() => {
    now = Date.now();
    const { publicBaseUrl } = loadConfig({ HOST: '0.0.0.0' });
    app = makeApp({ publicBaseUrl, clock: () => now });
  });

  afterEach(() => app.db.$client.close());

  it('advertises loopback metadata and OAuth endpoints', async () => {
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const response = await app.fetch(path);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain('0.0.0.0');
      expect(JSON.parse(text)).toMatchObject({
        resource: `${BASE}/mcp`,
        authorization_servers: [BASE],
      });
    }
    const response = await app.fetch('/.well-known/oauth-authorization-server');
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain('0.0.0.0');
    expect(JSON.parse(text)).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/token`,
      registration_endpoint: `${BASE}/register`,
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    });
  });

  it('discovers profile resources by syntax and enforces the endpoint resource on OAuth tokens', async () => {
    const admin = await setupAdmin(app);
    const exam = '/mcp/p/exam-prep';
    const metadata = '/.well-known/oauth-protected-resource';
    for (const path of [exam, '/mcp/p/missing-slug']) {
      const response = await app.fetch(metadata + path);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        resource: BASE + path,
        authorization_servers: [BASE],
      });
    }
    expect((await app.fetch(`${metadata}/mcp/p/Bad_Slug`)).status).toBe(404);

    const { client, tokens: examTokens } = await tokensFor(app.fetch, admin, BASE + exam);
    const { tokens: interview } = await tokensFor(app.fetch, admin, `${BASE}/mcp/p/interview-prep`);
    const { tokens: base } = await tokensFor(app.fetch, admin, `${BASE}/mcp`);
    const { tokens: noResource } = await tokensFor(app.fetch, admin, null);
    for (const [path, accessToken] of [
      [exam, undefined],
      [exam, base.access_token],
      [exam, noResource.access_token],
      [exam, interview.access_token],
      ['/mcp', examTokens.access_token],
    ] as const) {
      const response = accessToken
        ? await mcpAt(app.fetch, path, accessToken, TOOLS_LIST)
        : await app.fetch(path, json(TOOLS_LIST));
      expect(response.status).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toBe(
        `Bearer resource_metadata="${BASE}${metadata}${path}"${accessToken ? ', error="invalid_token"' : ''}`,
      );
    }
    expect((await mcp(app.fetch, noResource.access_token, TOOLS_LIST)).status).toBe(200);

    const preflight = await app.fetch(exam, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://chatgpt.com',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,mcp-session-id',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain(
      'mcp-session-id',
    );

    const grant = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: client.clientId,
      refresh_token: examTokens.refresh_token,
    });
    const mismatch = new URLSearchParams(grant);
    mismatch.set('resource', `${BASE}/mcp`);
    const rejected = await app.fetch('/token', form(mismatch));
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: 'invalid_target' });
    const refreshed = await app.fetch('/token', form(grant));
    expect(refreshed.status).toBe(200);
    const { access_token } = (await refreshed.json()) as Tokens;
    expect((await mcpAt(app.fetch, exam, access_token, TOOLS_LIST)).status).toBe(200);
    expect((await mcp(app.fetch, access_token, TOOLS_LIST)).status).toBe(401);
  });

  it('advertises explicit tool annotations with Notion connected', async () => {
    const { tokens } = await obtainTokens(app.fetch, setupAdmin(app));
    const user = app.db.select().from(schema.users).get();
    if (!user) throw new Error('Missing admin');
    const endpoint = 'https://mcp.notion.com/mcp';
    app.upstream.vault.saveCredentials(
      user.id,
      'notion',
      {
        accessToken: 'a',
        refreshToken: 'r',
        expiresAt: null,
        scope: null,
        mcpEndpoint: endpoint,
        resource: endpoint,
        tokenEndpoint: 'https://mcp.notion.com/token',
        client: { clientId: 'seed', clientSecret: null, authMethod: 'none' },
      },
      now,
    );
    await expectNotionToolAnnotations(app.fetch, tokens.access_token);
  });

  it.each(['missing', 'basic', 'garbage', 'expired', 'revoked', 'refresh', 'wrong resource'])(
    'challenges a request with %s credentials',
    async (kind) => {
      const headers = new Headers({
        'Content-Type': 'application/json',
        Origin: 'https://claude.ai',
      });
      if (kind === 'basic') headers.set('Authorization', 'Basic abc');
      else if (kind === 'garbage') headers.set('Authorization', 'Bearer garbage');
      else if (kind !== 'missing') {
        const { tokens } = await obtainTokens(app.fetch, setupAdmin(app));
        const { oauthTokens } = schema;
        const condition = eq(oauthTokens.tokenHash, sha256Hex(tokens.access_token));
        if (kind === 'expired') now += ACCESS_TOKEN_TTL_MS + 1;
        if (kind === 'revoked')
          app.db.update(oauthTokens).set({ revokedAt: now }).where(condition).run();
        if (kind === 'wrong resource')
          app.db
            .update(oauthTokens)
            .set({ resource: `${BASE}/other` })
            .where(condition)
            .run();
        headers.set(
          'Authorization',
          `Bearer ${kind === 'refresh' ? tokens.refresh_token : tokens.access_token}`,
        );
      }
      const response = await app.fetch('/mcp', { ...json(TOOLS_LIST), headers });
      expect(response.status).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toMatch(/^Bearer /);
      expect(response.headers.get('WWW-Authenticate')).toContain(
        `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
      );
      expect(response.headers.get('Access-Control-Expose-Headers')?.toLowerCase()).toContain(
        'mcp-session-id',
      );
      expect(response.headers.get('Access-Control-Expose-Headers')?.toLowerCase()).toContain(
        'www-authenticate',
      );
    },
  );

  it('accepts a valid token and exposes protocol headers to browser clients', async () => {
    const { tokens } = await obtainTokens(app.fetch, setupAdmin(app));
    expect((await mcp(app.fetch, tokens.access_token, TOOLS_LIST)).status).toBe(200);
    const preflight = await app.fetch('/mcp', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://claude.ai',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization,Mcp-Session-Id',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain(
      'mcp-session-id',
    );
  });
});
