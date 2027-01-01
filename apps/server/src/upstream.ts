import {
  type ConnectorTransaction,
  type Database,
  RequestStateSealer,
  SessionTokenSigner,
  StatusTicketSealer,
  schema,
  TokenVault,
  UpstreamConnector,
  UpstreamTransport,
  type VaultKeyring,
} from '@scopemcp/core';
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { GatewayContext } from './app.js';
import type { GoogleConfig } from './config.js';
import { adapterConfigured, readHumanSession, requireHumanSession } from './control-plane.js';
import { NotionOwnerMismatchError, notionPersonHash } from './notion-sign-in.js';

const { approvalRequests, sessionScopeRules } = schema;

export interface UpstreamServices {
  vault: TokenVault;
  sessionTokens: SessionTokenSigner;
  requestStates: RequestStateSealer;
  statusTickets: StatusTicketSealer;
  transport: UpstreamTransport;
  connector: UpstreamConnector;
  /** Google Drive's OAuth client, or undefined when Google Drive is not configured (D1, D11). */
  google?: GoogleConfig;
}

export function createUpstreamServices({
  db,
  vaultKeyring,
  now,
  fetch,
  revocationTimeoutMs,
  google,
}: {
  db: Database;
  vaultKeyring: VaultKeyring;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
  revocationTimeoutMs?: number;
  google?: GoogleConfig;
}): UpstreamServices {
  const vault = new TokenVault(db, vaultKeyring);
  // The quota header goes only to Drive MCP requests, never to OAuth endpoints.
  const extraHeadersByAdapter: Record<string, Record<string, string>> = google?.cloudProject
    ? { gdrive: { 'x-goog-user-project': google.cloudProject } }
    : {};
  return {
    vault,
    sessionTokens: new SessionTokenSigner(vaultKeyring),
    requestStates: new RequestStateSealer(vaultKeyring),
    statusTickets: new StatusTicketSealer(vaultKeyring),
    transport: new UpstreamTransport({ vault, now, fetch, extraHeadersByAdapter }),
    connector: new UpstreamConnector({ db, vault, now, fetch, revocationTimeoutMs }),
    ...(google !== undefined && { google }),
  };
}

export function mcpEndpointFor(ctx: GatewayContext, adapterId: string): string | undefined {
  if (adapterId === 'notion' && ctx.notionMcpUrl) return ctx.notionMcpUrl;
  if (adapterId === 'gdrive' && ctx.upstream.google?.mcpUrl) return ctx.upstream.google.mcpUrl;
  return ctx.adapters.get(adapterId)?.manifest.upstreamEndpoint;
}

/**
 * Invalidates every grant one user holds for one adapter (D7): deletes that user's session rules
 * for the adapter and expires that user's pending approvals for it. Other adapters, other users
 * and closed approvals are untouched. Returns the affected session IDs.
 */
export function invalidateAdapterGrants(
  tx: Pick<ConnectorTransaction, 'delete' | 'update'>,
  userId: string,
  adapterId: string,
  now: number,
): string[] {
  const deleted = tx
    .delete(sessionScopeRules)
    .where(and(eq(sessionScopeRules.userId, userId), eq(sessionScopeRules.adapterId, adapterId)))
    .returning({ sessionId: sessionScopeRules.sessionId })
    .all();
  const expired = tx
    .update(approvalRequests)
    .set({ status: 'EXPIRED', decidedAt: now })
    .where(
      and(
        eq(approvalRequests.userId, userId),
        eq(approvalRequests.adapterId, adapterId),
        eq(approvalRequests.status, 'PENDING'),
      ),
    )
    .returning({ sessionId: approvalRequests.sessionId })
    .all();
  return [...new Set([...deleted, ...expired].map(({ sessionId }) => sessionId))];
}

/** Adapters whose grants are bound to one verified upstream account (D7). */
function accountBound(ctx: GatewayContext, adapterId: string): boolean {
  return ctx.adapters.get(adapterId)?.manifest.authSpec.kind === 'oauth2_gcp';
}

export function registerUpstreamRoutes(app: Hono, ctx: GatewayContext) {
  const requireCsrf = requireHumanSession(ctx, { csrf: true });
  const { connector } = ctx.upstream;
  const clearCaps = (sessionIds: string[]) => {
    for (const sessionId of sessionIds) ctx.sessionCaps.clear(sessionId);
  };

  app.post('/api/adapters/:adapterId/connect', requireCsrf, async (c) => {
    const adapterId = c.req.param('adapterId');
    const adapter = ctx.adapters.get(adapterId);
    const mcpEndpoint = mcpEndpointFor(ctx, adapterId);
    if (!adapter || !mcpEndpoint) return c.json({ error: 'not_found' }, 404);
    // An unconfigured adapter never contacts its upstream (D11).
    if (!adapterConfigured(ctx, adapterId)) return c.json({ error: 'not_configured' }, 409);
    const { authSpec } = adapter.manifest;
    const { google } = ctx.upstream;
    let auth: Parameters<UpstreamConnector['begin']>[0]['auth'];
    if (authSpec.kind === 'oauth21_dcr') auth = { kind: 'oauth21_dcr' };
    else if (authSpec.kind === 'oauth2_gcp' && google) {
      auth = { kind: 'oauth2_gcp', clientId: google.clientId, clientSecret: google.clientSecret };
    } else return c.json({ error: 'unsupported_auth' }, 400);
    try {
      return c.json(
        await connector.begin({
          userId: c.get('humanSession').userId,
          adapterId,
          mcpEndpoint,
          redirectUri: `${ctx.publicBaseUrl}/api/adapters/${adapterId}/callback`,
          scopes: authSpec.scopes,
          auth,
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
    // Pending states of an unconfigured adapter stay unconsumed and nothing is exchanged.
    if (!adapterConfigured(ctx, adapterId)) return c.redirect(failure);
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
    let invalidated: string[] = [];
    try {
      await connector.complete({
        userId: session.userId,
        adapterId,
        state: states[0],
        code: codes[0],
        iss: issuers[0],
        ...(adapterId === 'notion' && {
          verifyAccount: async (credentials) => {
            if ((await notionPersonHash(ctx, credentials)) !== session.notionUserIdHash) {
              throw new NotionOwnerMismatchError('Notion owner does not match');
            }
          },
        }),
        // A different or unproven account loses every grant atomically with the new credential.
        ...(accountBound(ctx, adapterId) && {
          onAccountChanged: (tx: ConnectorTransaction) => {
            invalidated = invalidateAdapterGrants(tx, session.userId, adapterId, ctx.now());
          },
        }),
      });
      clearCaps(invalidated);
      return c.redirect(`/ui/?connected=${encodeURIComponent(adapterId)}`);
    } catch (error) {
      return c.redirect(
        error instanceof NotionOwnerMismatchError ? `${failure}&reason=different_account` : failure,
      );
    }
  });

  app.post('/api/adapters/:adapterId/disconnect', requireCsrf, async (c) => {
    const adapterId = c.req.param('adapterId');
    if (!ctx.adapters.get(adapterId)) return c.json({ error: 'not_found' }, 404);
    if (!adapterConfigured(ctx, adapterId)) return c.json({ error: 'not_configured' }, 409);
    const { userId } = c.get('humanSession');
    let invalidated: string[] = [];
    const { upstreamRevoked } = await connector.disconnect(
      userId,
      adapterId,
      accountBound(ctx, adapterId)
        ? {
            onDisconnect: (tx, credential) => {
              invalidated = invalidateAdapterGrants(tx, userId, adapterId, ctx.now());
              // Only an active credential with a verified account fingerprint, which is what
              // makes Drive available, is ever sent upstream (D11).
              return credential?.status === 'active' && credential.verifiedAccount;
            },
          }
        : {},
    );
    clearCaps(invalidated);
    return c.json({ ok: true, upstreamRevoked });
  });
}
