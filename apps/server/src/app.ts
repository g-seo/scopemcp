import type { AdapterRegistry, Database } from '@scopemcp/core';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { APPROVAL_CARD_RESOURCE } from './approval-card.js';
import { APPROVAL_TTL_MS, registerApprovalRoutes } from './approvals.js';
import { registerBindRoutes } from './bind.js';
import { registerControlPlane } from './control-plane.js';
import { RESERVED_TOOL_NAMES, registerMcp } from './mcp.js';
import { type McpToolHandler, type UiResource, validateExtensions } from './mcp-extensions.js';
import { registerNotionSignIn } from './notion-sign-in.js';
import { registerOAuth } from './oauth.js';
import { registerOnboardingRoutes } from './onboarding.js';
import { type ProtocolLogger, resolveProtocolLogger } from './protocol-debug.js';
import { createSessionCaps, type SessionCapsStore } from './session-caps.js';
import { registerFallbackSessionRoutes } from './session-fallbacks.js';
import { registerSessionRoutes } from './sessions.js';
import { registerUpstreamRoutes, type UpstreamServices } from './upstream.js';

export { createSessionCaps, type SessionCapsStore } from './session-caps.js';

export interface AppDependencies {
  db: Database;
  registerUi?: (app: Hono) => void;
  publicBaseUrl: string;
  adapters: AdapterRegistry;
  now?: () => number;
  approvalTtlMs?: number;
  sessionCaps?: SessionCapsStore;
  upstream: UpstreamServices;
  mcpTools?: readonly McpToolHandler[];
  uiResources?: readonly UiResource[];
  notionMcpUrl?: string;
  setupCode?: string;
  /** Used by createOriginPinningApp until first setup completes. */
  pinOriginOnSetup?: boolean;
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
  Omit<
    AppDependencies,
    | 'registerUi'
    | 'notionMcpUrl'
    | 'debugProtocol'
    | 'protocolLogger'
    | 'setupCode'
    | 'pinOriginOnSetup'
  >
> & {
  mcpResource: string;
  pinOriginOnSetup: boolean;
  notionMcpUrl?: string;
  setupCode?: string;
  /** Present only when protocol diagnostics are enabled. */
  protocolLog: ProtocolLogger | null;
};

export function createApp({
  db,
  registerUi,
  publicBaseUrl,
  adapters,
  now = Date.now,
  approvalTtlMs = APPROVAL_TTL_MS,
  sessionCaps = createSessionCaps(db),
  upstream,
  mcpTools = [],
  uiResources = [],
  notionMcpUrl,
  setupCode,
  pinOriginOnSetup = false,
  transportSessionLimitPerUser = TRANSPORT_SESSION_LIMIT_PER_USER,
  debugProtocol = false,
  protocolLogger,
}: AppDependencies): Hono {
  if (!Number.isSafeInteger(transportSessionLimitPerUser) || transportSessionLimitPerUser < 1) {
    throw new Error('transportSessionLimitPerUser must be a positive safe integer');
  }
  const builtInResources = [APPROVAL_CARD_RESOURCE, ...uiResources];
  validateExtensions(mcpTools, builtInResources, [
    ...RESERVED_TOOL_NAMES,
    ...adapters
      .ids()
      .flatMap((id) => adapters.get(id)?.manifest.exposedTools.map(({ name }) => name) ?? []),
  ]);
  const ctx: GatewayContext = {
    db,
    publicBaseUrl,
    mcpResource: `${publicBaseUrl}/mcp`,
    adapters,
    now,
    approvalTtlMs,
    sessionCaps,
    upstream,
    mcpTools,
    uiResources: builtInResources,
    notionMcpUrl,
    setupCode,
    pinOriginOnSetup,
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

  if (pinOriginOnSetup) {
    for (const path of [
      '/mcp',
      '/mcp/*',
      '/authorize',
      '/authorize/*',
      '/token',
      '/register',
      '/.well-known/*',
    ]) {
      app.use(path, async (c) => {
        c.header('Cache-Control', 'no-store');
        return c.json(
          {
            error: 'setup_required',
            message:
              'Finish first setup in the ScopeMCP web UI at /ui/setup before connecting an MCP client.',
          },
          503,
        );
      });
    }
  }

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
  registerOnboardingRoutes(app, ctx);
  registerUpstreamRoutes(app, ctx);
  registerBindRoutes(app, ctx);
  registerApprovalRoutes(app, ctx);
  registerFallbackSessionRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerNotionSignIn(app, ctx);
  registerOAuth(app, ctx);
  registerMcp(app, ctx);

  app.get('/', (c) => c.redirect('/ui/'));

  registerUi?.(app);

  app.notFound((c) => c.json({ error: 'not_found' }, 404));

  return app;
}
