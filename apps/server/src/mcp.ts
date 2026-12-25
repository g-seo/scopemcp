import { randomUUID } from 'node:crypto';
import { isPlainObject, runAdapterTool, SessionResolver, writeAuditLog } from '@scopemcp/core';
import type { Hono } from 'hono';
import type { GatewayContext } from './app.js';
import { createExpansionRequest } from './approvals.js';
import { issueBindTicket } from './bind.js';
import { adapterStatuses } from './control-plane.js';
import { authenticateBearer } from './oauth.js';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SERVER_INFO = { name: 'scopemcp', version: '0.0.0' };
const CAPABILITIES = { tools: { listChanged: false } };
const SCOPE_STATUS_TOOL = {
  name: 'scope_status',
  description: 'Check the gateway, adapter connections, and scope binding for this conversation.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

const SCOPE_SETUP_TOOL = {
  name: 'scope_setup',
  description:
    'Get a one-time link where the user chooses which documents this conversation may read.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};

const SCOPE_REQUEST_EXPANSION_TOOL = {
  name: 'scope_request_expansion',
  description:
    'Ask the user to approve one more document for this conversation. Access is granted only after the user approves it in the ScopeMCP web UI.',
  inputSchema: {
    type: 'object',
    properties: {
      adapterId: { type: 'string', enum: ['notion'] },
      selector: {
        type: 'object',
        properties: {
          resourceId: { type: 'string', format: 'uuid' },
          resourceType: { enum: ['page', 'database', 'folder'] },
          includeDescendants: { type: 'boolean' },
        },
        required: ['resourceId', 'resourceType', 'includeDescendants'],
        additionalProperties: false,
      },
      reason: { type: 'string', minLength: 1, maxLength: 500 },
    },
    required: ['adapterId', 'selector', 'reason'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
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
          .map(({ name, description, inputSchema, action }) => ({
            name,
            description,
            inputSchema,
            annotations: {
              readOnlyHint: action === 'read',
              destructiveHint: action !== 'read',
              openWorldHint: false,
            },
          }));
        return respond({
          tools: [
            SCOPE_STATUS_TOOL,
            ...(active.length ? [SCOPE_SETUP_TOOL, SCOPE_REQUEST_EXPANSION_TOOL] : []),
            ...exposed,
          ],
        });
      }
      case 'tools/call': {
        const name = params?.name;
        const adapter = ctx.adapters
          .ids()
          .map((id) => ctx.adapters.get(id))
          .find((entry) => entry?.manifest.exposedTools.some((tool) => tool.name === name));
        const spec = adapter?.manifest.exposedTools.find((tool) => tool.name === name);
        const gatewayTool =
          name === SCOPE_STATUS_TOOL.name ||
          name === SCOPE_SETUP_TOOL.name ||
          name === SCOPE_REQUEST_EXPANSION_TOOL.name;
        const started = performance.now();
        const ts = ctx.now();
        const audit = (decision: 'ALLOW' | 'DENY', reasonCode: string, sessionId: string | null) =>
          writeAuditLog(ctx.db, {
            ts,
            userId: token.userId,
            sessionId,
            adapterId: adapter?.manifest.id ?? 'gateway',
            tool: gatewayTool ? name : (spec?.name ?? 'unknown'),
            action: spec?.action ?? 'admin',
            decision,
            reasonCode,
            latencyMs: Math.round(performance.now() - started),
          });
        const resolved = sessions.resolve(request.params);
        const binding = resolved && !('error' in resolved) ? resolved : null;
        const session = binding ? sessions.lookup(token.userId, binding) : null;
        if (!gatewayTool && !spec) {
          audit('DENY', 'UNKNOWN_TOOL', session?.id ?? null);
          return c.json(rpcError(-32602, 'Unknown tool', id));
        }
        if (resolved && 'error' in resolved) {
          audit('DENY', resolved.error, null);
          return respond({
            content: [
              {
                type: 'text',
                text: 'AMBIGUOUS_SESSION_META: this request sent both _meta["com.anthropic/session"] and _meta["openai/session"], so ScopeMCP will not pick a conversation scope.',
              },
            ],
            structuredContent: { error: resolved.error },
            isError: true,
          });
        }
        if (!binding) {
          audit('DENY', 'SESSION_REQUIRED', null);
          return respond({
            content: [
              {
                type: 'text',
                text: 'SESSION_REQUIRED: this client did not send _meta["com.anthropic/session"] or _meta["openai/session"], so ScopeMCP cannot pick a scope for this conversation.',
              },
            ],
            structuredContent: { error: 'SESSION_REQUIRED' },
            isError: true,
          });
        }
        const rateLimited = () => {
          audit('DENY', 'RATE_LIMITED', session?.id ?? null);
          return respond({
            content: [
              {
                type: 'text',
                text: 'RATE_LIMITED: too many setup links were requested for this conversation or user. Try again in up to 15 minutes.',
              },
            ],
            structuredContent: { error: 'RATE_LIMITED' },
            isError: true,
          });
        };
        if (name === SCOPE_SETUP_TOOL.name) {
          const ticket = issueBindTicket(ctx, token.userId, binding);
          if (ticket.error) return rateLimited();
          audit('ALLOW', 'BIND_TICKET_ISSUED', session?.id ?? null);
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

        const notConfigured = () => {
          const ticket = issueBindTicket(ctx, token.userId, binding);
          if (ticket.error) return rateLimited();
          audit('DENY', 'SCOPE_NOT_CONFIGURED', session?.id ?? null);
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
        };

        if (name === SCOPE_REQUEST_EXPANSION_TOOL.name) {
          if (session?.status !== 'active') return notConfigured();
          const request = createExpansionRequest(ctx, {
            userId: token.userId,
            sessionId: session.id,
            args: params?.arguments,
          });
          if (request.error === 'SCOPE_NOT_CONFIGURED') return notConfigured();
          if (request.error === 'INVALID_REQUEST') {
            audit('DENY', 'INVALID_ARGS', session.id);
            return respond({
              content: [
                {
                  type: 'text',
                  text: 'INVALID_REQUEST: give adapterId, a valid selector and a reason.',
                },
              ],
              structuredContent: { error: 'INVALID_REQUEST' },
              isError: true,
            });
          }
          if (request.error === 'ALREADY_ALLOWED') {
            audit('DENY', 'ALREADY_ALLOWED', session.id);
            return respond({
              content: [
                {
                  type: 'text',
                  text: 'ALREADY_ALLOWED: this conversation can already read that selector.',
                },
              ],
              structuredContent: { error: 'ALREADY_ALLOWED' },
              isError: true,
            });
          }
          const { requestId, approvalUrl } = request;
          return respond({
            content: [
              {
                type: 'text',
                text: `PENDING_USER_APPROVAL: ask the user to open ${approvalUrl} to approve or deny request ${requestId}. Access is not granted until then.`,
              },
            ],
            structuredContent: { status: 'PENDING_USER_APPROVAL', requestId, approvalUrl },
            isError: false,
          });
        }

        if (adapter && spec) {
          const rules =
            session?.rules.filter((rule) => rule.adapterId === adapter.manifest.id) ?? [];
          if (session?.status !== 'active' || !rules.length) return notConfigured();
          return respond(
            await runAdapterTool({
              db: ctx.db,
              now: ctx.now,
              adapter,
              toolName: spec.name,
              args: isPlainObject(params?.arguments) ? params.arguments : {},
              userId: token.userId,
              sessionId: session.id,
              rules,
              transport: ctx.upstream.transport,
              sessionCaps: ctx.sessionCaps.forSession(session.id),
            }),
          );
        }
        audit('ALLOW', 'OK', session?.id ?? null);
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
