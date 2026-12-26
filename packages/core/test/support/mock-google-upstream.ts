import { createHash, generateKeyPairSync, type KeyObject, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:http';

/**
 * Local mock of Google OAuth 2.0 / OpenID Connect and the Drive MCP server
 * (drivemcp.googleapis.com/mcp/v1). Requests to Google's fixed endpoints are rewritten to this
 * mock by `mock.fetch`, so no test traffic leaves the machine.
 *
 * Tool responses follow the published Drive MCP schemas:
 * - get_file_metadata: id, title, mimeType, parentId, sharedDriveId, shortcutDetails.targetId
 * - read_file_content: fileContent, commentThreads, textFormattingNotSupported (no fileId)
 * - search_files: files and an optional nextPageToken
 */

const GOOGLE_ORIGINS = [
  'https://accounts.google.com',
  'https://oauth2.googleapis.com',
  'https://www.googleapis.com',
  'https://drivemcp.googleapis.com',
];
export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

export interface MockDriveFile {
  id: string;
  title: string;
  mimeType: string;
  parentId?: string | null;
  sharedDriveId?: string;
  shortcutDetails?: { targetId: string; targetMimeType?: string };
  fileContent?: string;
  textFormattingNotSupported?: boolean;
  commentThreads?: unknown[];
}

type Grant = { clientId: string; sub: string; accessTokens: Set<string> };
type Gate = { promise: Promise<void>; release: () => void };

function gate(): Gate {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

let signingKeys: { privateKey: KeyObject; publicKey: KeyObject; foreign: KeyObject } | undefined;

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export async function startMockGoogleUpstream({
  http = true,
  clientId = 'mock-client.apps.googleusercontent.com',
  clientSecret = 'mock-client-secret',
}: {
  http?: boolean;
  clientId?: string;
  clientSecret?: string;
} = {}) {
  let url = 'http://127.0.0.1:9877';
  const kid = randomUUID();
  signingKeys ??= {
    ...generateKeyPairSync('rsa', { modulusLength: 2048 }),
    foreign: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey,
  };
  const { privateKey, publicKey, foreign } = signingKeys;
  const codes = new Map<
    string,
    { clientId: string; redirectUri: string; challenge: string; sub: string }
  >();
  const accessTokens = new Map<string, Grant>();
  const refreshTokens = new Map<string, Grant>();
  const sessions = new Map<string, { accessToken: string; initialized: boolean }>();
  const toolCalls: { name: string; args: Record<string, unknown>; token: string }[] = [];
  const counts = {
    authorize: 0,
    codeExchange: 0,
    refresh: 0,
    jwks: 0,
    revoke: 0,
    initialize: 0,
    toolCalls: 0,
  };

  const mock = {
    clientId,
    clientSecret,
    get url(): string {
      return url;
    },
    get mcpUrl(): string {
      return `${url}/mcp/v1`;
    },
    counts,
    /** Clock in milliseconds used for ID token iat/exp. */
    now: () => Date.now(),
    /** OIDC subject of the account that completes the next authorization. */
    subject: 'google-subject-1',
    email: 'drive-user@example.com',
    expiresIn: 3599,
    /** Overrides merged into the next ID token's claims; `undefined` values delete a claim. */
    idTokenClaims: {} as Record<string, unknown>,
    idTokenHeader: {} as Record<string, unknown>,
    idTokenSignature: 'valid' as 'valid' | 'foreign' | 'tampered' | 'none',
    omitIdToken: false,
    rawIdToken: null as string | null,
    jwksStatus: 200,
    issParameter: false,
    refreshFailure: null as null | 'invalid_grant' | 'server_error',
    exchangeGate: null as Gate | null,
    refreshGate: null as Gate | null,
    revocationStatus: (_kind: 'refresh' | 'access' | 'unknown'): number => 200,
    revocationRequests: [] as { params: URLSearchParams; headers: Headers; contentType: string }[],
    authorizeParams: [] as URLSearchParams[],
    tokenRequests: [] as { params: URLSearchParams; headers: Headers }[],
    mcpRequests: [] as { method: string; headers: Headers }[],
    toolCalls,
    /** 'structured' returns structuredContent plus JSON text; 'text' returns JSON text only. */
    responseMode: 'structured' as 'structured' | 'text',
    toolResult: null as null | ((name: string, args: Record<string, unknown>) => unknown),
    files: new Map<string, MockDriveFile>(),
    pageSize: 100,
    lastTokens: null as null | Record<string, string | number>,
    gate,
    addFiles(...files: MockDriveFile[]): void {
      for (const file of files) mock.files.set(file.id, file);
    },
    /** Signs an ID token with the mock key, applying the configured overrides. */
    idToken(sub: string, audience = clientId): string {
      const nowSeconds = Math.floor(mock.now() / 1000);
      const claims: Record<string, unknown> = {
        iss: 'https://accounts.google.com',
        azp: audience,
        aud: audience,
        sub,
        email: mock.email,
        email_verified: true,
        iat: nowSeconds,
        exp: nowSeconds + 3600,
      };
      for (const [key, value] of Object.entries(mock.idTokenClaims)) {
        if (value === undefined) delete claims[key];
        else claims[key] = value;
      }
      const header = { alg: 'RS256', kid, typ: 'JWT', ...mock.idTokenHeader };
      const signingInput = `${b64(header)}.${b64(claims)}`;
      if (mock.idTokenSignature === 'none') return `${signingInput}.`;
      const key: KeyObject = mock.idTokenSignature === 'foreign' ? foreign : privateKey;
      const signature = sign('RSA-SHA256', Buffer.from(signingInput), key);
      if (mock.idTokenSignature === 'tampered') signature[0] = (signature[0] ?? 0) ^ 1;
      return `${signingInput}.${signature.toString('base64url')}`;
    },
    /** Issues tokens directly, for seeding stored credentials. */
    issueTokens(
      sub?: string,
      client = clientId,
      /** A specific access token to issue, such as a bare random bearer token. */
      access?: string,
    ): { accessToken: string; refreshToken: string } {
      const grant: Grant = { clientId: client, sub: sub ?? mock.subject, accessTokens: new Set() };
      const accessToken = access ?? `ya29.mock-${randomUUID()}`;
      const refreshToken = `1//mock-${randomUUID()}`;
      grant.accessTokens.add(accessToken);
      accessTokens.set(accessToken, grant);
      refreshTokens.set(refreshToken, grant);
      return { accessToken, refreshToken };
    },
    expireAccessTokens(): void {
      accessTokens.clear();
    },
    isAccessTokenActive: (token: string) => accessTokens.has(token),
    isRefreshTokenActive: (token: string) => refreshTokens.has(token),
    /** Follows an authorization URL and returns the callback parameters. */
    async authorize(
      authorizationUrl: string,
    ): Promise<{ code: string; state: string; iss: string | undefined }> {
      const response = await mock.fetch(authorizationUrl, { redirect: 'manual' });
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (response.status !== 302 || !location) {
        throw new Error(`Authorization failed with ${response.status}`);
      }
      const params = new URL(location).searchParams;
      return {
        code: params.get('code') ?? '',
        state: params.get('state') ?? '',
        iss: params.get('iss') ?? undefined,
      };
    },
    fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const original = input instanceof Request ? input.url : String(input);
      const origin = GOOGLE_ORIGINS.find(
        (candidate) => original === candidate || original.startsWith(`${candidate}/`),
      );
      const target = origin ? `${url}${original.slice(origin.length)}` : original;
      if (!target.startsWith(`${url}/`)) {
        return Promise.reject(new TypeError(`Mock refused non-local request to ${original}`));
      }
      if (http) return globalThis.fetch(target, init);
      return respond(new Request(target, init));
    },
    close(): Promise<void> {
      if (!http) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };

  function issue(grant: Grant, withIdToken: boolean, withRefresh: boolean) {
    const accessToken = `ya29.mock-${randomUUID()}`;
    grant.accessTokens.add(accessToken);
    accessTokens.set(accessToken, grant);
    const tokens: Record<string, string | number> = {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: mock.expiresIn,
      scope: `${DRIVE_READONLY_SCOPE} openid`,
    };
    if (withRefresh) {
      const refreshToken = `1//mock-${randomUUID()}`;
      refreshTokens.set(refreshToken, grant);
      tokens.refresh_token = refreshToken;
    }
    if (withIdToken && !mock.omitIdToken) {
      tokens.id_token = mock.rawIdToken ?? mock.idToken(grant.sub);
    }
    mock.lastTokens = tokens;
    return tokens;
  }

  function revokeGrant(grant: Grant) {
    for (const token of grant.accessTokens) accessTokens.delete(token);
    for (const [token, owner] of refreshTokens) if (owner === grant) refreshTokens.delete(token);
  }

  function metadata(file: MockDriveFile) {
    const { id, title, mimeType, parentId, sharedDriveId, shortcutDetails } = file;
    return {
      id,
      title,
      mimeType,
      ...(parentId !== undefined && { parentId }),
      ...(sharedDriveId !== undefined && { sharedDriveId }),
      ...(shortcutDetails !== undefined && { shortcutDetails }),
    };
  }

  function ancestors(file: MockDriveFile): string[] {
    const chain: string[] = [];
    let parent = file.parentId;
    while (parent && !chain.includes(parent)) {
      chain.push(parent);
      parent = mock.files.get(parent)?.parentId;
    }
    if (file.sharedDriveId && !chain.includes(file.sharedDriveId)) chain.push(file.sharedDriveId);
    return chain;
  }

  function search(args: Record<string, unknown>) {
    const query = typeof args.query === 'string' ? args.query : '';
    let files = [...mock.files.values()];
    for (const [, id] of query.matchAll(/'([^']+)' in parents/g)) {
      files = files.filter((file) => file.parentId === id);
    }
    for (const [, id] of query.matchAll(/'([^']+)' in ancestors/g)) {
      files = files.filter((file) => id && ancestors(file).includes(id));
    }
    for (const [, term] of query.matchAll(/(?:fullText|title|name) contains '([^']*)'/g)) {
      const needle = (term ?? '').toLowerCase();
      files = files.filter(
        (file) =>
          file.title.toLowerCase().includes(needle) ||
          (file.fileContent ?? '').toLowerCase().includes(needle),
      );
    }
    const start = typeof args.pageToken === 'string' ? Number(args.pageToken) || 0 : 0;
    const size = typeof args.pageSize === 'number' ? args.pageSize : mock.pageSize;
    const page = files.slice(start, start + size);
    return {
      files: page.map(metadata),
      ...(start + size < files.length && { nextPageToken: String(start + size) }),
    };
  }

  function toolResult(name: string, args: Record<string, unknown>) {
    if (mock.toolResult) return mock.toolResult(name, args);
    let structured: Record<string, unknown>;
    if (name === 'search_files') {
      structured = search(args);
    } else {
      const file = typeof args.fileId === 'string' ? mock.files.get(args.fileId) : undefined;
      if (!file || (name !== 'get_file_metadata' && name !== 'read_file_content')) {
        return { content: [{ type: 'text', text: 'File not found' }], isError: true };
      }
      structured =
        name === 'get_file_metadata'
          ? metadata(file)
          : {
              fileContent: file.fileContent ?? '',
              ...(args.includeComments === true &&
                file.commentThreads && { commentThreads: file.commentThreads }),
              ...(file.textFormattingNotSupported !== undefined && {
                textFormattingNotSupported: file.textFormattingNotSupported,
              }),
            };
    }
    const content = [{ type: 'text', text: JSON.stringify(structured) }];
    return mock.responseMode === 'structured'
      ? { content, structuredContent: structured }
      : { content };
  }

  async function respond(req: Request): Promise<Response> {
    const send = (status: number, body: unknown, headers?: Record<string, string>) =>
      Response.json(body, { status, headers });
    try {
      const { pathname, searchParams } = new URL(req.url);
      if (req.method === 'GET' && pathname === '/o/oauth2/v2/auth') {
        counts.authorize++;
        mock.authorizeParams.push(searchParams);
        const scopes = (searchParams.get('scope') ?? '').split(' ').sort();
        const redirectUri = searchParams.get('redirect_uri') ?? '';
        if (
          searchParams.get('client_id') !== clientId ||
          searchParams.get('response_type') !== 'code' ||
          searchParams.get('code_challenge_method') !== 'S256' ||
          !searchParams.get('code_challenge') ||
          searchParams.has('resource') ||
          scopes.join(' ') !== ['openid', DRIVE_READONLY_SCOPE].sort().join(' ') ||
          !URL.canParse(redirectUri)
        ) {
          return send(400, { error: 'invalid_request' });
        }
        const code = `4/mock-${randomUUID()}`;
        codes.set(code, {
          clientId,
          redirectUri,
          challenge: searchParams.get('code_challenge') ?? '',
          sub: mock.subject,
        });
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        target.searchParams.set('state', searchParams.get('state') ?? '');
        target.searchParams.set('scope', `${DRIVE_READONLY_SCOPE} openid`);
        if (mock.issParameter) target.searchParams.set('iss', 'https://accounts.google.com');
        return new Response(null, { status: 302, headers: { Location: target.href } });
      }
      if (req.method === 'GET' && pathname === '/oauth2/v3/certs') {
        counts.jwks++;
        if (mock.jwksStatus !== 200) return send(mock.jwksStatus, {});
        const jwk = publicKey.export({ format: 'jwk' });
        return send(200, { keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] });
      }
      if (req.method !== 'POST') return send(404, {});
      const body = await req.text();

      if (pathname === '/revoke') {
        counts.revoke++;
        const params = new URLSearchParams(body);
        mock.revocationRequests.push({
          params,
          headers: req.headers,
          contentType: req.headers.get('content-type') ?? '',
        });
        const token = params.get('token') ?? '';
        const grant = refreshTokens.get(token) ?? accessTokens.get(token);
        const kind = refreshTokens.has(token)
          ? 'refresh'
          : accessTokens.has(token)
            ? 'access'
            : 'unknown';
        const status = grant ? mock.revocationStatus(kind) : 400;
        if (grant && status === 200) revokeGrant(grant);
        return status === 200
          ? new Response(null, { status })
          : send(status, { error: 'invalid_token' });
      }

      if (pathname === '/token') {
        const params = new URLSearchParams(body);
        mock.tokenRequests.push({ params, headers: req.headers });
        const invalidGrant = () => send(400, { error: 'invalid_grant' });
        if (params.has('resource')) return send(400, { error: 'invalid_target' });
        if (
          req.headers.has('authorization') ||
          params.get('client_id') !== clientId ||
          params.get('client_secret') !== clientSecret
        ) {
          return send(401, { error: 'invalid_client' });
        }
        if (params.get('grant_type') === 'authorization_code') {
          counts.codeExchange++;
          await mock.exchangeGate?.promise;
          const code = params.get('code') ?? '';
          const grant = codes.get(code);
          codes.delete(code);
          const challenge = createHash('sha256')
            .update(params.get('code_verifier') ?? '')
            .digest('base64url');
          if (
            !grant ||
            grant.challenge !== challenge ||
            grant.clientId !== params.get('client_id') ||
            grant.redirectUri !== params.get('redirect_uri')
          ) {
            return invalidGrant();
          }
          return send(
            200,
            issue(
              { clientId: grant.clientId, sub: grant.sub, accessTokens: new Set() },
              true,
              true,
            ),
          );
        }
        if (params.get('grant_type') === 'refresh_token') {
          counts.refresh++;
          await mock.refreshGate?.promise;
          if (mock.refreshFailure === 'invalid_grant') return invalidGrant();
          if (mock.refreshFailure === 'server_error') return send(500, { error: 'server_error' });
          const grant = refreshTokens.get(params.get('refresh_token') ?? '');
          if (!grant || grant.clientId !== params.get('client_id')) return invalidGrant();
          // Google keeps the refresh token and returns only a new access token.
          return send(200, issue(grant, false, false));
        }
        return send(400, { error: 'unsupported_grant_type' });
      }

      if (pathname !== '/mcp/v1') return send(404, {});
      const { id, method, params } = JSON.parse(body);
      mock.mcpRequests.push({ method, headers: req.headers });
      const accessToken = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      if (!accessTokens.has(accessToken)) return send(401, {});
      if (method === 'initialize') {
        counts.initialize++;
        const sessionId = randomUUID();
        sessions.set(sessionId, { accessToken, initialized: false });
        return send(
          200,
          {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-drivemcp', version: '1' },
            },
          },
          { 'Mcp-Session-Id': sessionId },
        );
      }
      const session = sessions.get(req.headers.get('mcp-session-id') ?? '');
      if (
        !session ||
        session.accessToken !== accessToken ||
        req.headers.get('mcp-protocol-version') !== '2025-06-18'
      ) {
        return send(400, {});
      }
      if (method === 'notifications/initialized') {
        session.initialized = true;
        return new Response(null, { status: 202 });
      }
      if (method !== 'tools/call' || !session.initialized) return send(400, {});
      counts.toolCalls++;
      const args: Record<string, unknown> = params?.arguments ?? {};
      mock.toolCalls.push({ name: String(params?.name), args, token: accessToken });
      return send(200, { jsonrpc: '2.0', id, result: toolResult(String(params?.name), args) });
    } catch {
      req.signal.throwIfAborted();
      return send(400, { error: 'invalid_request' });
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      const response = await respond(
        new Request(new URL(req.url ?? '/', url), {
          method: req.method,
          headers,
          body: chunks.length ? Buffer.concat(chunks) : undefined,
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.destroy();
    }
  });
  if (!http) return mock;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a mock port');
  url = `http://127.0.0.1:${address.port}`;
  return mock;
}

export type MockGoogleUpstream = Awaited<ReturnType<typeof startMockGoogleUpstream>>;
