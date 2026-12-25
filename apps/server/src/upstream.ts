import {
  type Database,
  SessionTokenSigner,
  TokenVault,
  UpstreamConnector,
  UpstreamTransport,
  type VaultKeyring,
} from '@scopemcp/core';
import type { Hono } from 'hono';
import type { GatewayContext } from './app.js';
import { readHumanSession, requireHumanSession } from './control-plane.js';

export interface UpstreamServices {
  vault: TokenVault;
  sessionTokens: SessionTokenSigner;
  transport: UpstreamTransport;
  connector: UpstreamConnector;
}

export function createUpstreamServices({
  db,
  vaultKeyring,
  now,
  fetch,
  revocationTimeoutMs,
}: {
  db: Database;
  vaultKeyring: VaultKeyring;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
  revocationTimeoutMs?: number;
}): UpstreamServices {
  const vault = new TokenVault(db, vaultKeyring);
  return {
    vault,
    sessionTokens: new SessionTokenSigner(vaultKeyring),
    transport: new UpstreamTransport({ vault, now, fetch }),
    connector: new UpstreamConnector({ db, vault, now, fetch, revocationTimeoutMs }),
  };
}

export function mcpEndpointFor(ctx: GatewayContext, adapterId: string): string | undefined {
  if (adapterId === 'notion' && ctx.notionMcpUrl) return ctx.notionMcpUrl;
  return ctx.adapters.get(adapterId)?.manifest.upstreamEndpoint;
}

export function registerUpstreamRoutes(app: Hono, ctx: GatewayContext) {
  const requireCsrf = requireHumanSession(ctx, { csrf: true });
  const { connector } = ctx.upstream;

  app.post('/api/adapters/:adapterId/connect', requireCsrf, async (c) => {
    const adapterId = c.req.param('adapterId');
    const adapter = ctx.adapters.get(adapterId);
    const mcpEndpoint = mcpEndpointFor(ctx, adapterId);
    if (!adapter || !mcpEndpoint) return c.json({ error: 'not_found' }, 404);
    const { authSpec } = adapter.manifest;
    if (authSpec.kind !== 'oauth21_dcr') return c.json({ error: 'unsupported_auth' }, 400);
    try {
      return c.json(
        await connector.begin({
          userId: c.get('humanSession').userId,
          adapterId,
          mcpEndpoint,
          redirectUri: `${ctx.publicBaseUrl}/api/adapters/${adapterId}/callback`,
          scopes: authSpec.scopes,
        }),
      );
    } catch {
      return c.json({ error: 'upstream_unavailable' }, 502);
    }
  });

  app.get('/api/adapters/:adapterId/callback', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const session = readHumanSession(c, ctx);
    if (!session) return c.redirect('/ui/login?next=/ui/');
    const adapterId = c.req.param('adapterId');
    if (!ctx.adapters.get(adapterId)) return c.json({ error: 'not_found' }, 404);
    const failure = `/ui/?connect_error=${encodeURIComponent(adapterId)}`;
    const query = new URL(c.req.url).searchParams;
    const codes = query.getAll('code');
    const states = query.getAll('state');
    const issuers = query.getAll('iss');
    if (
      query.has('error') ||
      codes.length !== 1 ||
      !codes[0] ||
      states.length !== 1 ||
      !states[0] ||
      issuers.length > 1
    ) {
      return c.redirect(failure);
    }
    try {
      await connector.complete({
        userId: session.userId,
        adapterId,
        state: states[0],
        code: codes[0],
        iss: issuers[0],
      });
      return c.redirect(`/ui/?connected=${encodeURIComponent(adapterId)}`);
    } catch {
      return c.redirect(failure);
    }
  });

  app.post('/api/adapters/:adapterId/disconnect', requireCsrf, async (c) => {
    const adapterId = c.req.param('adapterId');
    if (!ctx.adapters.get(adapterId)) return c.json({ error: 'not_found' }, 404);
    const { upstreamRevoked } = await connector.disconnect(c.get('humanSession').userId, adapterId);
    return c.json({ ok: true, upstreamRevoked });
  });
}
