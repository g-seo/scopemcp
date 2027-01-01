import { randomUUID } from 'node:crypto';
import { type Database, isProfileSlug, schema } from '@scopemcp/core';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Context, Hono } from 'hono';
import { html, raw } from 'hono/html';
import type { GatewayContext } from './app.js';
import { checkCsrf, readHumanSession, readJson } from './control-plane.js';
import { hasLinkedOwner } from './notion-sign-in.js';
import { pageHead } from './page-style.js';
import {
  type AuthMethodClass,
  classifyAuthMethod,
  classifyGrantType,
  classifyResource,
  type ProtocolEvent,
  redirectHosts,
} from './protocol-debug.js';
import { pkceChallengeS256, randomToken, safeEqual, sha256Hex } from './security.js';

const { oauthAuthorizationCodes, oauthClients, oauthTokens } = schema;
export const ACCESS_TOKEN_TTL_MS = 3_600_000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUTH_CODE_TTL_MS = 300_000;
const SCOPE = 'mcp';
const GRANT_TYPES = ['authorization_code', 'refresh_token'];
const RESPONSE_TYPES = ['code'];
const TOKEN_AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const;
const PUBLIC_HOSTS = ['claude.ai', 'chatgpt.com', 'chat.openai.com'];
const LOCAL_HOSTS = ['localhost', '127.0.0.1'];

type AuthorizationCode = typeof oauthAuthorizationCodes.$inferSelect;
type Token = typeof oauthTokens.$inferSelect;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export function isAllowedRedirectUri(uri: string): boolean {
  const url = URL.parse(uri);
  const hostname = /^https?:\/\/([a-z0-9.]+)(?=[:/?]|$)/i.exec(uri)?.[1]?.toLowerCase();
  if (!url || !hostname || hostname !== url.hostname || uri.includes('#') || /[\s\\]/.test(uri)) {
    return false;
  }
  if (url.username || url.password) return false;
  if (LOCAL_HOSTS.includes(hostname)) return url.protocol === 'http:' || url.protocol === 'https:';
  return PUBLIC_HOSTS.includes(hostname) && url.protocol === 'https:';
}

export function profileResource(ctx: GatewayContext, slug: string): string {
  return `${ctx.mcpResource}/p/${slug}`;
}

export function profileMetadataUrl(ctx: GatewayContext, slug: string): string {
  return `${ctx.publicBaseUrl}/.well-known/oauth-protected-resource/mcp/p/${slug}`;
}

export function resolveResource(value: string | null, ctx: GatewayContext): string | null {
  if (!value) return ctx.mcpResource;
  const resource = value.replace(/\/$/, '');
  if (resource === ctx.mcpResource) return resource;
  const prefix = profileResource(ctx, '');
  return resource.startsWith(prefix) && isProfileSlug(resource.slice(prefix.length))
    ? resource
    : null;
}

function isSupportedList(value: unknown, supported: string[]): value is string[] {
  return (
    Array.isArray(value) && value.length > 0 && value.every((entry) => supported.includes(entry))
  );
}

function validateAuthorizeParams(params: URLSearchParams, ctx: GatewayContext) {
  const clientId = params.get('client_id');
  const redirectUri = params.get('redirect_uri');
  const codeChallenge = params.get('code_challenge');
  const resource = resolveResource(params.get('resource'), ctx);

  if (!hasUniqueParams(params) || params.get('response_type') !== 'code') {
    return {
      error: 'invalid_request',
      error_description: 'Expected a single value per parameter and response_type=code',
    };
  }
  if (!clientId) return { error: 'invalid_request', error_description: 'client_id is required' };
  const client = ctx.db
    .select()
    .from(oauthClients)
    .where(eq(oauthClients.clientId, clientId))
    .get();
  if (!client) return { error: 'invalid_request', error_description: 'Unknown client_id' };
  if (
    !redirectUri ||
    !isAllowedRedirectUri(redirectUri) ||
    !client.redirectUris.includes(redirectUri)
  ) {
    return {
      error: 'invalid_request',
      error_description: 'redirect_uri must match a registered URI',
    };
  }
  if (
    !codeChallenge ||
    !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) ||
    params.get('code_challenge_method') !== 'S256'
  ) {
    return {
      error: 'invalid_request',
      error_description: 'PKCE with an S256 code challenge is required',
    };
  }
  if (!resource) return { error: 'invalid_target', error_description: 'Unsupported resource' };
  if (params.has('scope') && params.get('scope') !== SCOPE) {
    return { error: 'invalid_scope', error_description: 'The supported scope is mcp' };
  }

  return { client, redirectUri, codeChallenge, resource, state: params.get('state') };
}

function hasUniqueParams(params: URLSearchParams): boolean {
  return new Set(params.keys()).size === params.size;
}

async function readForm(c: Context): Promise<URLSearchParams | null> {
  const mediaType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/x-www-form-urlencoded') return null;
  return new URLSearchParams(await c.req.text());
}

function setConsentHeaders(c: Context) {
  c.header('X-Frame-Options', 'DENY');
  c.header('Content-Security-Policy', "frame-ancestors 'none'");
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
}

function revokeFamily(tx: Transaction, familyId: string, now: number) {
  tx.update(oauthTokens)
    .set({ revokedAt: now })
    .where(and(eq(oauthTokens.familyId, familyId), isNull(oauthTokens.revokedAt)))
    .run();
}

function issueTokens(
  tx: Transaction,
  {
    clientId,
    userId,
    resource,
    scope,
    familyId,
  }: Pick<Token, 'clientId' | 'userId' | 'resource' | 'scope' | 'familyId'>,
  now: number,
) {
  const accessToken = `smcp_at_${randomToken()}`;
  const refreshToken = `smcp_rt_${randomToken()}`;
  const common = { clientId, userId, resource, scope, familyId };
  tx.insert(oauthTokens)
    .values([
      {
        ...common,
        tokenHash: sha256Hex(accessToken),
        tokenType: 'access',
        expiresAt: now + ACCESS_TOKEN_TTL_MS,
      },
      {
        ...common,
        tokenHash: sha256Hex(refreshToken),
        tokenType: 'refresh',
        expiresAt: now + REFRESH_TOKEN_TTL_MS,
      },
    ])
    .run();
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_MS / 1000,
    refresh_token: refreshToken,
    scope,
  };
}

function matchesCode(
  code: AuthorizationCode,
  clientId: string,
  params: URLSearchParams,
  now: number,
) {
  const verifier = params.get('code_verifier');
  return (
    code.expiresAt > now &&
    code.clientId === clientId &&
    code.redirectUri === params.get('redirect_uri') &&
    verifier &&
    /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) &&
    safeEqual(pkceChallengeS256(verifier), code.codeChallenge)
  );
}

/** Classifies the client authentication a /token request attempted, without reading secrets. */
function attemptedAuthMethod(c: Context, params: URLSearchParams | null): AuthMethodClass {
  const authorization = c.req.header('Authorization');
  if (authorization !== undefined) {
    return /^Basic(?:\s|$)/i.test(authorization) ? 'client_secret_basic' : 'unknown';
  }
  return params?.has('client_secret') ? 'client_secret_post' : 'none';
}

type ClientAuthentication =
  | { client: typeof oauthClients.$inferSelect }
  | { status: 400 | 401; error: 'invalid_request' | 'invalid_client'; basic: boolean };

function authenticateClient(
  c: Context,
  params: URLSearchParams,
  ctx: GatewayContext,
): ClientAuthentication {
  const authorization = c.req.header('Authorization');
  const basic = /^Basic(?:\s|$)/i.test(authorization ?? '');
  const invalidClient = { status: 401, error: 'invalid_client', basic } as const;
  let clientId = params.get('client_id');
  let secret = params.get('client_secret');
  let method = params.has('client_secret') ? 'client_secret_post' : 'none';

  if (authorization !== undefined) {
    const encoded = /^Basic +([A-Za-z0-9+/]+={0,2})$/i.exec(authorization)?.[1];
    if (!encoded) return invalidClient;
    const bytes = Buffer.from(encoded, 'base64');
    const canonical = bytes.toString('base64');
    if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) return invalidClient;
    try {
      const credentials = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      const separator = credentials.indexOf(':');
      if (separator < 0) return invalidClient;
      const basicId = decodeURIComponent(credentials.slice(0, separator).replace(/\+/g, ' '));
      const basicSecret = decodeURIComponent(credentials.slice(separator + 1).replace(/\+/g, ' '));
      if (params.has('client_secret') || (clientId !== null && clientId !== basicId)) {
        return { status: 400, error: 'invalid_request', basic };
      }
      clientId = basicId;
      secret = basicSecret;
      method = 'client_secret_basic';
    } catch {
      return invalidClient;
    }
  }

  if (!clientId) return invalidClient;
  const client = ctx.db
    .select()
    .from(oauthClients)
    .where(eq(oauthClients.clientId, clientId))
    .get();
  if (!client || client.authMethod !== method) return invalidClient;
  if (
    method !== 'none' &&
    (!secret || !client.clientSecretHash || !safeEqual(sha256Hex(secret), client.clientSecretHash))
  ) {
    return invalidClient;
  }
  return { client };
}

export function authenticateBearer(
  c: Context,
  ctx: GatewayContext,
  resource = ctx.mcpResource,
): Token | null {
  const token = /^Bearer +([^\s,]+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
  if (!token) return null;
  return (
    ctx.db
      .select()
      .from(oauthTokens)
      .where(
        and(
          eq(oauthTokens.tokenHash, sha256Hex(token)),
          eq(oauthTokens.tokenType, 'access'),
          eq(oauthTokens.resource, resource),
          gt(oauthTokens.expiresAt, ctx.now()),
          isNull(oauthTokens.revokedAt),
        ),
      )
      .get() ?? null
  );
}

export function registerOAuth(app: Hono, ctx: GatewayContext) {
  const { publicBaseUrl, mcpResource } = ctx;
  const log = (event: ProtocolEvent) => ctx.protocolLog?.(event);
  const resourceClass = (resource: string | null | undefined) =>
    classifyResource(resource, mcpResource);
  type DiscoveryEndpoint = Extract<ProtocolEvent, { event: 'oauth.discovery' }>['endpoint'];
  const protectedResource = (c: Context, endpoint: DiscoveryEndpoint, resource: string | null) => {
    log({
      event: 'oauth.discovery',
      endpoint,
      status: resource === null ? 404 : 200,
      resolvedResource: resourceClass(resource),
    });
    if (resource === null) return c.json({ error: 'not_found' }, 404);
    return c.json({
      resource,
      authorization_servers: [publicBaseUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: [SCOPE],
      resource_name: 'ScopeMCP',
    });
  };
  app.get('/.well-known/oauth-protected-resource', (c) =>
    protectedResource(c, '/.well-known/oauth-protected-resource', mcpResource),
  );
  app.get('/.well-known/oauth-protected-resource/mcp', (c) =>
    protectedResource(c, '/.well-known/oauth-protected-resource/mcp', mcpResource),
  );
  app.get('/.well-known/oauth-protected-resource/mcp/p/:slug', (c) => {
    const slug = c.req.param('slug');
    return protectedResource(
      c,
      '/.well-known/oauth-protected-resource/mcp/p/:slug',
      isProfileSlug(slug) ? profileResource(ctx, slug) : null,
    );
  });
  app.get('/.well-known/oauth-authorization-server', (c) => {
    log({
      event: 'oauth.discovery',
      endpoint: '/.well-known/oauth-authorization-server',
      status: 200,
      resolvedResource: null,
    });
    return c.json({
      issuer: publicBaseUrl,
      authorization_endpoint: `${publicBaseUrl}/authorize`,
      token_endpoint: `${publicBaseUrl}/token`,
      registration_endpoint: `${publicBaseUrl}/register`,
      response_types_supported: RESPONSE_TYPES,
      grant_types_supported: GRANT_TYPES,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: TOKEN_AUTH_METHODS,
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    });
  });

  app.post('/register', async (c) => {
    c.header('Cache-Control', 'no-store');
    const event: Extract<ProtocolEvent, { event: 'oauth.register' }> = {
      event: 'oauth.register',
      status: 0,
      error: null,
      authMethod: null,
      redirectHosts: null,
    };
    const response = await register(c, event);
    event.status = response.status;
    log(event);
    return response;
  });

  async function register(
    c: Context,
    event: Extract<ProtocolEvent, { event: 'oauth.register' }>,
  ): Promise<Response> {
    const { body, response } = await readJson(c);
    if (response) {
      event.error = response.status === 415 ? 'unsupported_media_type' : 'invalid_request';
      return response;
    }
    const {
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
    } = body;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length < 1 ||
      redirectUris.length > 10 ||
      !redirectUris.every((uri) => typeof uri === 'string' && isAllowedRedirectUri(uri))
    ) {
      event.error = 'invalid_redirect_uri';
      return c.json({ error: 'invalid_redirect_uri' }, 400);
    }
    event.redirectHosts = redirectHosts(redirectUris);
    const requestedMethod = body.token_endpoint_auth_method ?? 'none';
    const authMethod = TOKEN_AUTH_METHODS.find((method) => method === requestedMethod);
    event.authMethod = classifyAuthMethod(requestedMethod, TOKEN_AUTH_METHODS);
    if (
      (grantTypes !== undefined && !isSupportedList(grantTypes, GRANT_TYPES)) ||
      (responseTypes !== undefined && !isSupportedList(responseTypes, RESPONSE_TYPES)) ||
      !authMethod
    ) {
      event.error = 'invalid_client_metadata';
      return c.json({ error: 'invalid_client_metadata' }, 400);
    }

    const clientId = randomUUID();
    const clientSecret = authMethod === 'none' ? null : `smcp_cs_${randomToken()}`;
    const clientName =
      typeof body.client_name === 'string' ? body.client_name.slice(0, 200) : 'MCP client';
    const createdAt = ctx.now();
    ctx.db
      .insert(oauthClients)
      .values({
        clientId,
        clientName,
        redirectUris,
        authMethod,
        clientSecretHash: clientSecret ? sha256Hex(clientSecret) : null,
        createdAt,
      })
      .run();
    return c.json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(createdAt / 1000),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: grantTypes ?? GRANT_TYPES,
        response_types: RESPONSE_TYPES,
        token_endpoint_auth_method: authMethod,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      },
      201,
    );
  }

  type ConsentEvent = Extract<ProtocolEvent, { event: 'oauth.authorize' | 'oauth.approve' }>;
  const consentEvent = (event: ConsentEvent['event']): ConsentEvent => ({
    event,
    status: 0,
    error: null,
    outcome: null,
    resourceParamPresent: false,
    resolvedResource: null,
    redirectHosts: null,
  });
  const validatedConsent = (
    event: ConsentEvent,
    result: ReturnType<typeof validateAuthorizeParams>,
  ) => {
    if (result.client) {
      event.resolvedResource = resourceClass(result.resource);
      event.redirectHosts = redirectHosts([result.redirectUri]);
    } else {
      event.error = result.error;
    }
  };

  app.get('/authorize', async (c) => {
    const event = consentEvent('oauth.authorize');
    const response = await authorize(c, event);
    event.status = response.status;
    log(event);
    return response;
  });

  async function authorize(c: Context, event: ConsentEvent): Promise<Response> {
    setConsentHeaders(c);
    const url = new URL(c.req.url);
    event.resourceParamPresent = url.searchParams.has('resource');
    const result = validateAuthorizeParams(url.searchParams, ctx);
    validatedConsent(event, result);
    if (!result.client) return c.json(result, 400);
    const session = readHumanSession(c, ctx);
    if (!session) {
      event.outcome = 'login_required';
      const linked = hasLinkedOwner(ctx.db);
      const login = `/ui/${linked ? 'login' : 'setup'}?next=${encodeURIComponent(url.pathname + url.search)}`;
      return c.html(
        html`<!doctype html><html lang="en"><head>${raw(pageHead('Sign in to ScopeMCP'))}</head><body><main class="card"><h1>ScopeMCP</h1>
        <p>${linked ? 'Sign in to approve the connection.' : 'Set up ScopeMCP to approve the connection.'}</p>
        <a class="button" href="${login}">${linked ? 'Sign in with Notion' : 'Set up ScopeMCP'}</a></main></body></html>`,
        401,
      );
    }

    const fields = {
      client_id: result.client.clientId,
      redirect_uri: result.redirectUri,
      response_type: 'code',
      code_challenge: result.codeChallenge,
      code_challenge_method: 'S256',
      resource: result.resource,
      scope: SCOPE,
      ...(result.state === null ? {} : { state: result.state }),
      csrf_token: session.csrfSecret,
    };
    event.outcome = 'consent_shown';
    return c.html(html`<!doctype html><html lang="en"><head>${raw(pageHead('Approve ScopeMCP connection'))}</head><body><main class="card"><h1>Approve ScopeMCP connection</h1>
      <p><strong>${result.client.clientName}</strong> is requesting a connection to ScopeMCP.</p>
      <p>After you approve, you return to <strong>${new URL(result.redirectUri).host}</strong>.</p>
      <form method="post" action="/authorize/approve">
        ${Object.entries(fields).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`)}
        <button class="primary" name="action" value="approve">Approve</button>
        <button name="action" value="deny">Deny</button>
      </form></main></body></html>`);
  }

  app.post('/authorize/approve', async (c) => {
    const event = consentEvent('oauth.approve');
    const response = await approve(c, event);
    event.status = response.status;
    log(event);
    return response;
  });

  async function approve(c: Context, event: ConsentEvent): Promise<Response> {
    setConsentHeaders(c);
    const params = await readForm(c);
    event.resourceParamPresent = params?.has('resource') ?? false;
    const session = readHumanSession(c, ctx);
    if (!session) {
      event.error = 'unauthenticated';
      return c.json({ error: 'unauthenticated' }, 401);
    }
    if (!params || !checkCsrf(params.get('csrf_token'), session)) {
      event.error = 'csrf_invalid';
      return c.json({ error: 'csrf_invalid' }, 403);
    }
    const result = validateAuthorizeParams(params, ctx);
    validatedConsent(event, result);
    if (!result.client) return c.json(result, 400);
    const redirect = new URL(result.redirectUri);
    redirect.searchParams.set('iss', publicBaseUrl);
    if (result.state !== null) redirect.searchParams.set('state', result.state);
    if (params.get('action') === 'deny') {
      event.outcome = 'access_denied';
      redirect.searchParams.set('error', 'access_denied');
      return c.redirect(redirect.href);
    }

    const code = randomToken();
    const now = ctx.now();
    ctx.db
      .insert(oauthAuthorizationCodes)
      .values({
        codeHash: sha256Hex(code),
        clientId: result.client.clientId,
        userId: session.userId,
        redirectUri: result.redirectUri,
        codeChallenge: result.codeChallenge,
        resource: result.resource,
        scope: SCOPE,
        familyId: randomUUID(),
        createdAt: now,
        expiresAt: now + AUTH_CODE_TTL_MS,
      })
      .run();
    redirect.searchParams.set('code', code);
    event.outcome = 'code_issued';
    return c.redirect(redirect.href);
  }

  app.post('/token', async (c) => {
    const event: Extract<ProtocolEvent, { event: 'oauth.token' }> = {
      event: 'oauth.token',
      status: 0,
      error: null,
      grantType: null,
      authMethod: 'none',
      resourceParamPresent: false,
      resolvedResource: null,
    };
    const response = await token(c, event);
    event.status = response.status;
    log(event);
    return response;
  });

  async function token(
    c: Context,
    event: Extract<ProtocolEvent, { event: 'oauth.token' }>,
  ): Promise<Response> {
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    const params = await readForm(c);
    event.authMethod = attemptedAuthMethod(c, params);
    event.resourceParamPresent = params?.has('resource') ?? false;
    event.grantType = classifyGrantType(params?.get('grant_type') ?? null, GRANT_TYPES);
    if (!params || !hasUniqueParams(params)) {
      event.error = 'invalid_request';
      return c.json({ error: 'invalid_request' }, 400);
    }
    const authentication = authenticateClient(c, params, ctx);
    if ('error' in authentication) {
      const { basic, error, status } = authentication;
      event.error = error;
      if (basic) c.header('WWW-Authenticate', 'Basic realm="ScopeMCP"');
      return c.json({ error }, status);
    }
    const { client } = authentication;

    const grant = params.get('grant_type');
    const now = ctx.now();
    // Only the resource bound to the issued tokens leaves the transaction, for diagnostics.
    let issuedResource: string | null = null;
    const requested = params.get('resource');
    const resource = requested === null ? undefined : resolveResource(requested, ctx);
    const result = ctx.db.transaction(
      (tx) => {
        if (grant === 'authorization_code') {
          const codeHash = sha256Hex(params.get('code') ?? '');
          const code = tx
            .select()
            .from(oauthAuthorizationCodes)
            .where(eq(oauthAuthorizationCodes.codeHash, codeHash))
            .get();
          if (!code) return { error: 'invalid_grant' };
          if (code.usedAt !== null) {
            revokeFamily(tx, code.familyId, now);
            return { error: 'invalid_grant' };
          }
          tx.update(oauthAuthorizationCodes)
            .set({ usedAt: now })
            .where(eq(oauthAuthorizationCodes.codeHash, codeHash))
            .run();
          if (!matchesCode(code, client.clientId, params, now)) return { error: 'invalid_grant' };
          if (resource !== undefined && resource !== code.resource)
            return { error: 'invalid_target' };
          issuedResource = code.resource;
          return issueTokens(tx, code, now);
        }

        if (grant === 'refresh_token') {
          const tokenHash = sha256Hex(params.get('refresh_token') ?? '');
          const token = tx
            .select()
            .from(oauthTokens)
            .where(and(eq(oauthTokens.tokenHash, tokenHash), eq(oauthTokens.tokenType, 'refresh')))
            .get();
          if (!token || token.clientId !== client.clientId) return { error: 'invalid_grant' };
          if (token.revokedAt !== null) {
            revokeFamily(tx, token.familyId, now);
            return { error: 'invalid_grant' };
          }
          if (token.expiresAt <= now) return { error: 'invalid_grant' };
          if (resource !== undefined && resource !== token.resource)
            return { error: 'invalid_target' };
          tx.update(oauthTokens)
            .set({ revokedAt: now })
            .where(eq(oauthTokens.tokenHash, tokenHash))
            .run();
          issuedResource = token.resource;
          return issueTokens(tx, token, now);
        }
        return { error: 'unsupported_grant_type' };
      },
      { behavior: 'immediate' },
    );
    if ('error' in result) {
      event.error = result.error;
      return c.json(result, 400);
    }
    event.resolvedResource = resourceClass(issuedResource);
    return c.json(result, 200);
  }
}
