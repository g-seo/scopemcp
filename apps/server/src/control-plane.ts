import { type ConnectorTransaction, schema } from '@scopemcp/core';
import { and, eq, isNotNull } from 'drizzle-orm';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { GatewayContext } from './app.js';
import { randomToken, safeEqual, sha256Hex } from './security.js';

const { users, webUiSessions, upstreamCredentials } = schema;
const SESSION_COOKIE = 'scopemcp_session';
const WEB_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
type HumanSession = Pick<
  typeof webUiSessions.$inferSelect,
  'sessionHash' | 'userId' | 'csrfSecret'
> & { notionUserIdHash: string };
type ControlPlaneEnv = { Variables: { humanSession: HumanSession } };

export function readHumanSession(c: Context, ctx: GatewayContext): HumanSession | null {
  const cookie = getCookie(c, SESSION_COOKIE);
  if (!cookie) return null;
  const sessionHash = sha256Hex(cookie);
  const session = ctx.db
    .select({
      userId: webUiSessions.userId,
      csrfSecret: webUiSessions.csrfSecret,
      expiresAt: webUiSessions.expiresAt,
      notionUserIdHash: users.notionUserIdHash,
    })
    .from(webUiSessions)
    .innerJoin(users, eq(users.id, webUiSessions.userId))
    .where(and(eq(webUiSessions.sessionHash, sessionHash), isNotNull(users.notionUserIdHash)))
    .get();
  if (!session?.notionUserIdHash) return null;
  if (session.expiresAt <= ctx.now()) {
    ctx.db.delete(webUiSessions).where(eq(webUiSessions.sessionHash, sessionHash)).run();
    return null;
  }
  return {
    sessionHash,
    userId: session.userId,
    csrfSecret: session.csrfSecret,
    notionUserIdHash: session.notionUserIdHash,
  };
}

export function insertHumanSession(tx: ConnectorTransaction, userId: string, now: number) {
  const token = randomToken();
  tx.insert(webUiSessions)
    .values({
      sessionHash: sha256Hex(token),
      userId,
      csrfSecret: randomToken(),
      expiresAt: now + WEB_SESSION_TTL_MS,
    })
    .run();
  return token;
}

export function setSessionCookie(c: Context, ctx: GatewayContext, token: string) {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    secure: ctx.publicBaseUrl.startsWith('https:'),
    maxAge: WEB_SESSION_TTL_MS / 1000,
  });
}

export function checkCsrf(provided: unknown, session: HumanSession): boolean {
  return typeof provided === 'string' && safeEqual(provided, session.csrfSecret);
}

export const rejectBearer: MiddlewareHandler = async (c, next) => {
  c.header('Cache-Control', 'no-store');
  if (c.req.header('Authorization') !== undefined) {
    return c.json({ error: 'forbidden' }, 403);
  }
  await next();
};

export function requireHumanSession(
  ctx: GatewayContext,
  { csrf }: { csrf: boolean },
): MiddlewareHandler<ControlPlaneEnv> {
  return async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const session = readHumanSession(c, ctx);
    if (!session) return c.json({ error: 'unauthenticated' }, 401);
    if (csrf && !checkCsrf(c.req.header('X-CSRF-Token'), session)) {
      return c.json({ error: 'csrf_invalid' }, 403);
    }
    c.set('humanSession', session);
    await next();
  };
}

export async function readJson(c: Context) {
  const mediaType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return { response: c.json({ error: 'unsupported_media_type' }, 415) };
  }
  try {
    const body: unknown = await c.req.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return { body: body as Record<string, unknown> };
    }
  } catch {
    // Malformed JSON and non-object payloads both fail validation.
  }
  return { response: c.json({ error: 'invalid_request' }, 400) };
}

/**
 * Whether an adapter's upstream may be contacted at all. Google Drive needs the operator's GCP
 * OAuth client (D1); without it, stored Drive credentials and grants stay dormant (D11).
 */
export function adapterConfigured(ctx: GatewayContext, adapterId: string): boolean {
  const adapter = ctx.adapters.get(adapterId);
  if (!adapter) return false;
  return adapter.manifest.authSpec.kind !== 'oauth2_gcp' || ctx.upstream.google !== undefined;
}

/** A stored account-bound credential is usable only with a verified account fingerprint (D7). */
function hasAccountFingerprint(ctx: GatewayContext, userId: string, adapterId: string): boolean {
  try {
    return Boolean(
      ctx.upstream.vault.loadCredentials(userId, adapterId)?.credentials.accountKeyHash,
    );
  } catch {
    return false;
  }
}

/**
 * Connection status of every registered adapter for one user. 'active' means configured and
 * usable: an unconfigured adapter reports 'not_configured' even when SQLite holds an active
 * credential, and an account-bound credential without a verified fingerprint reports
 * 'reauth_required'. Credentials, fingerprints and client secrets are never included.
 */
export function adapterStatuses(ctx: GatewayContext, userId: string) {
  const credentials = ctx.db
    .select({
      adapterId: upstreamCredentials.adapterId,
      status: upstreamCredentials.status,
    })
    .from(upstreamCredentials)
    .where(eq(upstreamCredentials.userId, userId))
    .all();
  const statuses = new Map(credentials.map(({ adapterId, status }) => [adapterId, status]));
  return ctx.adapters.ids().map((id) => {
    const manifest = ctx.adapters.get(id)?.manifest;
    const configured = adapterConfigured(ctx, id);
    let status: string = statuses.get(id) ?? 'not_connected';
    if (!configured) status = 'not_configured';
    else if (
      status === 'active' &&
      manifest?.authSpec.kind === 'oauth2_gcp' &&
      !hasAccountFingerprint(ctx, userId, id)
    ) {
      status = 'reauth_required';
    }
    return { id, displayName: manifest?.displayName ?? id, configured, status };
  });
}

/** IDs of the adapters that are configured and active for this user. */
export function availableAdapterIds(ctx: GatewayContext, userId: string): Set<string> {
  return new Set(
    adapterStatuses(ctx, userId)
      .filter(({ status }) => status === 'active')
      .map(({ id }) => id),
  );
}

export function isAdapterAvailable(ctx: GatewayContext, userId: string, adapterId: string) {
  return availableAdapterIds(ctx, userId).has(adapterId);
}

export function registerControlPlane(app: Hono, ctx: GatewayContext) {
  const api = new Hono<ControlPlaneEnv>();
  const requireSession = requireHumanSession(ctx, { csrf: false });

  api.get('/api/session', requireSession, (c) => {
    const { userId, csrfSecret } = c.get('humanSession');
    return c.json({ user: { id: userId, label: 'Signed in with Notion' }, csrfToken: csrfSecret });
  });

  api.post('/api/logout', requireHumanSession(ctx, { csrf: true }), (c) => {
    ctx.db
      .delete(webUiSessions)
      .where(eq(webUiSessions.sessionHash, c.get('humanSession').sessionHash))
      .run();
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: ctx.publicBaseUrl.startsWith('https:') });
    return c.json({ ok: true });
  });

  api.get('/api/status', requireSession, (c) =>
    c.json({
      publicBaseUrl: ctx.publicBaseUrl,
      mcpUrl: ctx.mcpResource,
      adapters: adapterStatuses(ctx, c.get('humanSession').userId),
    }),
  );

  app.route('/', api);
}
