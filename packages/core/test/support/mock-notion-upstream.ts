import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';

export const MOCK_NOTION_PERSON_ID = '12abcd33-7190-4a91-89a1-cb362ce722f7';

type Tokens = {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
};

export async function startMockNotionUpstream({ http = true } = {}) {
  let url = 'http://127.0.0.1:9876';
  const counts = {
    register: 0,
    authorize: 0,
    codeExchange: 0,
    refresh: 0,
    toolCalls: 0,
    getSelf: 0,
    revoke: 0,
  };
  const clients = new Map<string, string>();
  const codes = new Map<string, URLSearchParams>();
  const accessTokens = new Set<string>();
  const refreshTokens = new Map<string, string>();
  const toolCallTokens: string[] = [];
  const sessions = new Map<string, { accessToken: string; initialized: boolean }>();
  const mock = {
    get url() {
      return url;
    },
    get mcpUrl() {
      return `${url}/mcp`;
    },
    counts,
    toolCallTokens,
    self: { id: MOCK_NOTION_PERSON_ID, type: 'person', name: 'Test Person' } as unknown,
    selfFailure: null as 'http_500' | 'is_error' | 'unknown_tool' | null,
    toolResult: null as null | ((name: string, args: unknown) => unknown),
    refreshFailure: null as null | 'invalid_grant' | 'server_error',
    refreshDelayMs: 0,
    exchangeDelayMs: 0,
    issParameterSupported: true,
    revocationEndpoint: 'token' as 'token' | 'revoke' | null,
    revocationStatus: (_hint: string | null): number => 200,
    revocationDelayMs: 0,
    revocationRequests: [] as URLSearchParams[],
    sse: false,
    expiresIn: 3600,
    lastAuthorizeParams: null as URLSearchParams | null,
    lastTokens: null as Tokens | null,
    issueTokens(clientId: string) {
      const tokens = {
        access_token: `v2:access:${randomUUID()}`,
        refresh_token: `v2:refresh:${randomUUID()}`,
        token_type: 'bearer',
        expires_in: mock.expiresIn,
        scope: '',
      };
      accessTokens.add(tokens.access_token);
      refreshTokens.set(tokens.refresh_token, clientId);
      mock.lastTokens = tokens;
      return tokens;
    },
    expireAccessTokens() {
      accessTokens.clear();
    },
    fetch: (input: string | URL | Request, init?: RequestInit) => respond(new Request(input, init)),
    close() {
      if (!http) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
  async function respond(req: Request): Promise<Response> {
    const send = (status: number, body: unknown, headers?: Record<string, string>) =>
      Response.json(body, { status, headers });
    try {
      const { pathname, searchParams } = new URL(req.url);
      if (req.method === 'GET') {
        if (pathname === '/.well-known/oauth-protected-resource/mcp') {
          return send(200, { resource: mock.mcpUrl, authorization_servers: [url] });
        }
        if (pathname === '/.well-known/oauth-authorization-server') {
          return send(200, {
            issuer: url,
            authorization_endpoint: `${url}/authorize`,
            token_endpoint: `${url}/token`,
            registration_endpoint: `${url}/register`,
            code_challenge_methods_supported: ['S256'],
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            ...(mock.issParameterSupported && {
              authorization_response_iss_parameter_supported: true,
            }),
            ...(mock.revocationEndpoint && {
              revocation_endpoint: `${url}/${mock.revocationEndpoint}`,
            }),
          });
        }
        if (pathname === '/authorize') {
          counts.authorize++;
          mock.lastAuthorizeParams = searchParams;
          const redirect = clients.get(searchParams.get('client_id') ?? '');
          if (
            !redirect ||
            redirect !== searchParams.get('redirect_uri') ||
            searchParams.get('code_challenge_method') !== 'S256' ||
            searchParams.get('resource') !== mock.mcpUrl
          ) {
            return send(400, { error: 'invalid_request' });
          }
          const code = randomUUID();
          codes.set(code, searchParams);
          const target = new URL(redirect);
          target.search = new URLSearchParams({
            code,
            state: searchParams.get('state') ?? '',
            iss: url,
          }).toString();
          return new Response(null, { status: 302, headers: { Location: target.href } });
        }
      }
      if (req.method !== 'POST') return send(404, {});
      const body = await req.text();
      if (pathname === '/register') {
        counts.register++;
        const registration = JSON.parse(body);
        if (
          registration.token_endpoint_auth_method !== 'none' ||
          !registration.grant_types?.includes('authorization_code') ||
          !registration.grant_types?.includes('refresh_token') ||
          !registration.response_types?.includes('code') ||
          typeof registration.redirect_uris?.[0] !== 'string'
        )
          return send(400, {});
        const clientId = randomUUID();
        clients.set(clientId, registration.redirect_uris[0]);
        return send(201, { client_id: clientId });
      }
      if (pathname === '/token' || pathname === '/revoke') {
        const params = new URLSearchParams(body);
        if (
          (pathname === '/revoke' && mock.revocationEndpoint === 'revoke') ||
          (pathname === '/token' &&
            mock.revocationEndpoint === 'token' &&
            params.has('token') &&
            !params.has('grant_type'))
        ) {
          counts.revoke++;
          mock.revocationRequests.push(params);
          if (mock.revocationDelayMs) {
            await setTimeout(mock.revocationDelayMs, undefined, { signal: req.signal });
          }
          const status = mock.revocationStatus(params.get('token_type_hint'));
          const token = params.get('token') ?? '';
          if (status >= 200 && status < 300) {
            accessTokens.delete(token);
            refreshTokens.delete(token);
          }
          return new Response(null, { status });
        }
        if (pathname !== '/token') return send(404, {});
        const clientId = params.get('client_id') ?? '';
        const invalidGrant = () => send(400, { error: 'invalid_grant' });
        if (params.get('resource') !== mock.mcpUrl || !clientId) return invalidGrant();
        if (params.get('grant_type') === 'authorization_code') {
          counts.codeExchange++;
          if (mock.exchangeDelayMs) await setTimeout(mock.exchangeDelayMs);
          const code = params.get('code') ?? '';
          const grant = codes.get(code);
          codes.delete(code);
          const challenge = createHash('sha256')
            .update(params.get('code_verifier') ?? '')
            .digest('base64url');
          if (
            !grant ||
            grant.get('code_challenge') !== challenge ||
            grant.get('client_id') !== clientId ||
            grant.get('redirect_uri') !== params.get('redirect_uri')
          )
            return invalidGrant();
          return send(200, mock.issueTokens(clientId));
        }
        if (params.get('grant_type') === 'refresh_token') {
          counts.refresh++;
          if (mock.refreshDelayMs) await setTimeout(mock.refreshDelayMs);
          if (mock.refreshFailure === 'invalid_grant') return invalidGrant();
          if (mock.refreshFailure === 'server_error') return send(500, { error: 'server_error' });
          const refresh = params.get('refresh_token') ?? '';
          if (refreshTokens.get(refresh) !== clientId) return invalidGrant();
          refreshTokens.delete(refresh);
          return send(200, mock.issueTokens(clientId));
        }
        return send(400, { error: 'unsupported_grant_type' });
      }
      if (pathname !== '/mcp') return send(404, {});
      const accessToken = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      if (!accessTokens.has(accessToken)) return send(401, {});
      const { id, method, params } = JSON.parse(body);
      if (method === 'initialize') {
        const sessionId = randomUUID();
        sessions.set(sessionId, { accessToken, initialized: false });
        return send(
          200,
          { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18' } },
          {
            'Mcp-Session-Id': sessionId,
          },
        );
      }
      const session = sessions.get(req.headers.get('mcp-session-id') ?? '');
      if (
        !session ||
        session.accessToken !== accessToken ||
        req.headers.get('mcp-protocol-version') !== '2025-06-18'
      )
        return send(400, {});
      if (method === 'notifications/initialized') {
        session.initialized = true;
        return new Response(null, { status: 202 });
      }
      if (method !== 'tools/call' || !session.initialized) return send(400, {});
      if (params.name === 'notion-get-self') {
        counts.getSelf++;
        if (mock.selfFailure === 'http_500') return send(500, {});
        if (mock.selfFailure === 'unknown_tool') {
          return send(200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Unknown tool' },
          });
        }
        const content = [
          {
            type: 'text',
            text: JSON.stringify({
              workspace: { id: 'workspace', name: 'Test Workspace' },
              user: mock.self,
            }),
          },
        ];
        return send(200, {
          jsonrpc: '2.0',
          id,
          result: { content, isError: mock.selfFailure === 'is_error' },
        });
      }
      counts.toolCalls++;
      toolCallTokens.push(accessToken);
      const content = [
        { type: 'text', text: JSON.stringify({ tool: params.name, args: params.arguments }) },
      ];
      const result = mock.toolResult
        ? mock.toolResult(String(params.name), params.arguments)
        : { content };
      const rpc = { jsonrpc: '2.0', id, result };
      if (!mock.sse) return send(200, rpc);
      const events = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode('data: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n'),
          );
          // Leave the stream open to verify the client stops reading after its response.
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify(rpc, null, 2).split('\n').join('\ndata: ')}\n\n`,
            ),
          );
        },
      });
      return new Response(events, { headers: { 'Content-Type': 'text/event-stream' } });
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
      const response = await mock.fetch(new URL(req.url ?? '/', url), {
        method: req.method,
        headers,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      const reader = response.body?.getReader();
      if (reader) {
        res.once('close', () => {
          void reader.cancel();
        });
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(value);
        }
      }
      res.end();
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
  if (!address || typeof address === 'string') throw new Error('Expected an upstream port');
  url = `http://127.0.0.1:${address.port}`;
  return mock;
}

export type MockNotionUpstream = Awaited<ReturnType<typeof startMockNotionUpstream>>;
