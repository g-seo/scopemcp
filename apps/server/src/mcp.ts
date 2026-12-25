import { randomUUID } from 'node:crypto';
import { SessionResolver } from '@scopemcp/core';
import type { Hono } from 'hono';
import type { GatewayContext } from './app.js';
import { issueBindTicket } from './bind.js';
import { adapterStatuses } from './control-plane.js';
import { authenticateBearer } from './oauth.js';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SERVER_INFO = { name: 'scopemcp', version: '0.0.0' };
const CAPABILITIES = { tools: { listChanged: false } };
const ACCESS_DENIED_OR_NOT_FOUND = 'ACCESS_DENIED_OR_NOT_FOUND';
const SCOPE_STATUS_TOOL = {
  name: 'scope_status',
  description: 'Check the gateway, adapter connections, and scope binding for this conversation.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

const SCOPE_SETUP_TOOL = {
  name: 'scope_setup',
  description:
    'Get a one-time link where the user chooses which documents this conversation may read.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function rpcError(code: number, message: string, id: string | number | null = null) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function registerMcp(app: Hono, ctx: GatewayContext) {
  const sessions = new SessionResolver(ctx.db);
  app.on(['GET', 'POST', 'DELETE'], '/mcp', async (c) => {
    const token = authenticateBearer(c, ctx);
    if (!token) {
      const metadata = `${ctx.publicBaseUrl}/.well-known/oauth-protected-resource/mcp`;
      const error = c.req.header('Authorization') !== undefined ? ', error="invalid_token"' : '';
      c.header('WWW-Authenticate', `Bearer resource_metadata="${metadata}"${error}`);
      return c.json({ error: 'invalid_token' }, 401);
    }

    c.header('Cache-Control', 'no-store');
    if (c.req.method !== 'POST') {
      c.header('Allow', 'POST');
      return c.json({ error: 'method_not_allowed' }, 405);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(rpcError(-32700, 'Parse error'), 400);
    }
    if (Array.isArray(body)) return c.json(rpcError(-32600, 'Invalid request'), 400);
    const request = asObject(body);
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return c.json(rpcError(-32600, 'Invalid request'));
    }

    // Transport session IDs are advisory. Every request authenticates independently.
    const { id, method } = request;
    if (!Object.hasOwn(request, 'id')) return c.body(null, 202);
    if (id !== null && typeof id !== 'number' && typeof id !== 'string') {
      return c.json(rpcError(-32600, 'Invalid request'));
    }
    const params = asObject(request.params);
    const respond = (result: Record<string, unknown>) => c.json({ jsonrpc: '2.0', id, result });

    switch (method) {
      case 'server/discover':
        return respond({
          supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
          capabilities: CAPABILITIES,
          serverInfo: SERVER_INFO,
        });
      case 'initialize': {
        const requested = params?.protocolVersion;
        const protocolVersion =
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
        c.header('Mcp-Session-Id', randomUUID());
        return respond({ protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO });
      }
      case 'ping':
        return respond({});
      case 'tools/list': {
        const active = adapterStatuses(ctx, token.userId).filter(
          ({ status }) => status === 'active',
        );
        const exposed = active
          .flatMap(({ id }) => ctx.adapters.get(id)?.manifest.exposedTools ?? [])
          .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
        return respond({
          tools: [SCOPE_STATUS_TOOL, ...(active.length ? [SCOPE_SETUP_TOOL] : []), ...exposed],
        });
      }
      case 'tools/call': {
        const name = params?.name;
        const adapterId = ctx.adapters
          .ids()
          .find((id) =>
            ctx.adapters.get(id)?.manifest.exposedTools.some((tool) => tool.name === name),
          );
        if (name !== SCOPE_STATUS_TOOL.name && name !== SCOPE_SETUP_TOOL.name && !adapterId) {
          return c.json(rpcError(-32602, 'Unknown tool', id));
        }
        const binding = sessions.resolve(request.params);
        if (!binding) {
          return respond({
            content: [
              {
                type: 'text',
                text: 'SESSION_REQUIRED: this client did not send _meta["com.anthropic/session"], so ScopeMCP cannot pick a scope for this conversation.',
              },
            ],
            structuredContent: { error: 'SESSION_REQUIRED' },
            isError: true,
          });
        }
        if (name === SCOPE_SETUP_TOOL.name) {
          const ticket = issueBindTicket(ctx, token.userId, binding);
          return respond({
            content: [
              {
                type: 'text',
                text: `Ask the user to open this link within 15 minutes to choose what this conversation may read: ${ticket.setupUrl}`,
              },
            ],
            structuredContent: ticket,
            isError: false,
          });
        }

        const session = sessions.lookup(token.userId, binding);
        if (name !== SCOPE_STATUS_TOOL.name) {
          if (
            session?.status !== 'active' ||
            !session.rules.some((rule) => rule.adapterId === adapterId)
          ) {
            const ticket = issueBindTicket(ctx, token.userId, binding);
            return respond({
              content: [
                {
                  type: 'text',
                  text: `SCOPE_NOT_CONFIGURED: this conversation has no document scope yet. Ask the user to open ${ticket.setupUrl} to choose one.`,
                },
              ],
              structuredContent: { error: 'SCOPE_NOT_CONFIGURED', ...ticket },
              isError: true,
            });
          }
          return respond({
            content: [{ type: 'text', text: ACCESS_DENIED_OR_NOT_FOUND }],
            isError: true,
          });
        }
        const status = {
          gateway: { status: 'ok', version: SERVER_INFO.version, mcpUrl: ctx.mcpResource },
          auth: { authenticated: true, clientId: token.clientId, scope: token.scope },
          adapters: adapterStatuses(ctx, token.userId),
          session: session
            ? {
                binding: binding.bindingKind,
                status: session.status,
                label: session.label,
                rules: session.rules.map(
                  ({ adapterId, selectorType, selector, actions, displayLabel }) => ({
                    adapterId,
                    selectorType,
                    selector,
                    actions,
                    displayLabel,
                  }),
                ),
              }
            : { binding: binding.bindingKind, status: 'unbound' },
        };
        return respond({
          content: [{ type: 'text', text: JSON.stringify(status) }],
          structuredContent: status,
          isError: false,
        });
      }
      default:
        return c.json(rpcError(-32601, 'Method not found', id));
    }
  });
}
