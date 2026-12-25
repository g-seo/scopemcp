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
import { registerSessionRoutes } from './sessions.js';
import { registerUpstreamRoutes, type UpstreamServices } from './upstream.js';

export interface AppDependencies {
  db: Database;
  /** Absolute path of the built web UI. */
  webDist: string;
  publicBaseUrl: string;
  adapters: AdapterRegistry;
  now?: () => number;
  approvalTtlMs?: number;
  upstream: UpstreamServices;
  notionMcpUrl?: string;
}

export type GatewayContext = Required<Omit<AppDependencies, 'webDist' | 'notionMcpUrl'>> & {
  mcpResource: string;
  notionMcpUrl?: string;
};

export function createApp({
  db,
  webDist,
  publicBaseUrl,
  adapters,
  now = Date.now,
  approvalTtlMs = APPROVAL_TTL_MS,
  upstream,
  notionMcpUrl,
}: AppDependencies): Hono {
  const ctx: GatewayContext = {
    db,
    publicBaseUrl,
    mcpResource: `${publicBaseUrl}/mcp`,
    adapters,
    now,
    approvalTtlMs,
    upstream,
    notionMcpUrl,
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
    allowHeaders: ['Authorization', 'Content-Type', 'Mcp-Session-Id', 'Mcp-Protocol-Version'],
    exposeHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'],
    maxAge: 600,
  });
  for (const path of ['/mcp', '/token', '/register', '/.well-known/*']) {
    app.use(path, protocolCors);
  }
  registerControlPlane(app, ctx);
  registerUpstreamRoutes(app, ctx);
  registerBindRoutes(app, ctx);
  registerApprovalRoutes(app, ctx);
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
