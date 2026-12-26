import { serveStatic } from '@hono/node-server/serve-static';
import type { AdapterRegistry, Database } from '@scopemcp/core';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { APPROVAL_TTL_MS, registerApprovalRoutes } from './approvals.js';
import { registerBindRoutes } from './bind.js';
import { registerControlPlane } from './control-plane.js';
import { registerMcp } from './mcp.js';
import { registerOAuth } from './oauth.js';
import { type ProtocolLogger, resolveProtocolLogger } from './protocol-debug.js';
import { registerFallbackSessionRoutes } from './session-fallbacks.js';
import { registerSessionRoutes } from './sessions.js';
import { registerUpstreamRoutes, type UpstreamServices } from './upstream.js';

export interface SessionCapsStore {
  forSession(sessionId: string): {
    has(ref: string): Promise<boolean>;
    grant(ref: string): Promise<void>;
  };
  has(sessionId: string, ref: string): boolean;
  clear(sessionId: string): void;
}

export function createSessionCaps(): SessionCapsStore {
  const caps = new Map<string, Set<string>>();
  return {
    forSession(sessionId) {
      const refs = caps.get(sessionId) ?? new Set<string>();
      caps.set(sessionId, refs);
      return {
        async has(ref) {
          return refs.has(ref);
        },
        async grant(ref) {
          // A tool call started before clear() cannot restore revoked grants.
          if (caps.get(sessionId) === refs) refs.add(ref);
        },
      };
    },
    has(sessionId, ref) {
      return caps.get(sessionId)?.has(ref) ?? false;
    },
    clear(sessionId) {
      caps.get(sessionId)?.clear();
      caps.delete(sessionId);
    },
  };
}

export interface AppDependencies {
  db: Database;
  /** Absolute path of the built web UI. */
  webDist: string;
  publicBaseUrl: string;
  adapters: AdapterRegistry;
  now?: () => number;
  approvalTtlMs?: number;
  sessionCaps?: SessionCapsStore;
  upstream: UpstreamServices;
  notionMcpUrl?: string;
  /**
   * Maximum signed-session transport records kept per user, shared across all of that
   * user's OAuth clients. The oldest record is evicted first.
   */
  transportSessionLimitPerUser?: number;
  /** Enables metadata-only protocol diagnostics (SCOPEMCP_DEBUG_PROTOCOL). */
  debugProtocol?: boolean;
  /** Receives protocol diagnostics when enabled. Defaults to structured console output. */
  protocolLogger?: ProtocolLogger;
}

export const TRANSPORT_SESSION_LIMIT_PER_USER = 1_000;

export type GatewayContext = Required<
  Omit<AppDependencies, 'webDist' | 'notionMcpUrl' | 'debugProtocol' | 'protocolLogger'>
> & {
  mcpResource: string;
  notionMcpUrl?: string;
  /** Present only when protocol diagnostics are enabled. */
  protocolLog: ProtocolLogger | null;
};

export function createApp({
  db,
  webDist,
  publicBaseUrl,
  adapters,
  now = Date.now,
  approvalTtlMs = APPROVAL_TTL_MS,
  sessionCaps = createSessionCaps(),
  upstream,
  notionMcpUrl,
  transportSessionLimitPerUser = TRANSPORT_SESSION_LIMIT_PER_USER,
  debugProtocol = false,
  protocolLogger,
}: AppDependencies): Hono {
  if (!Number.isSafeInteger(transportSessionLimitPerUser) || transportSessionLimitPerUser < 1) {
    throw new Error('transportSessionLimitPerUser must be a positive safe integer');
  }
  const ctx: GatewayContext = {
    db,
    publicBaseUrl,
    mcpResource: `${publicBaseUrl}/mcp`,
    adapters,
    now,
    approvalTtlMs,
    sessionCaps,
    upstream,
    notionMcpUrl,
    transportSessionLimitPerUser,
    protocolLog: resolveProtocolLogger(debugProtocol, protocolLogger),
  };
  const app = new Hono();

  app.get('/healthz', (c) => {
    try {
      db.get(sql`select 1`);
      return c.json({ status: 'ok' });
    } catch {
      return c.json({ status: 'unavailable' }, 503);
    }
  });

  const protocolCors = cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Authorization',
      'Content-Type',
      'Mcp-Session-Id',
      'Mcp-Protocol-Version',
      'Mcp-Method',
      'Mcp-Name',
    ],
    exposeHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'],
    maxAge: 600,
  });
  for (const path of ['/mcp', '/mcp/p/*', '/token', '/register', '/.well-known/*']) {
    app.use(path, protocolCors);
  }
  registerControlPlane(app, ctx);
  registerUpstreamRoutes(app, ctx);
  registerBindRoutes(app, ctx);
  registerApprovalRoutes(app, ctx);
  registerFallbackSessionRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerOAuth(app, ctx);
  registerMcp(app, ctx);

  app.get('/', (c) => c.redirect('/ui/'));

  // Only /ui falls back to index.html. Unknown MCP, OAuth and API paths must stay 404.
  const stripPrefix = (path: string) => path.replace(/^\/ui/, '');
  app.get('/ui/*', serveStatic({ root: webDist, rewriteRequestPath: stripPrefix }));
  app.get('/ui/assets/*', (c) => c.notFound());
  app.get('/ui/*', serveStatic({ root: webDist, path: 'index.html' }));

  app.notFound((c) => c.json({ error: 'not_found' }, 404));

  return app;
}
