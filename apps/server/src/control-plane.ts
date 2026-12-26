import { randomUUID } from 'node:crypto';
import { schema } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { GatewayContext } from './app.js';
import {
  DUMMY_PASSWORD_HASH,
  hashPassword,
  randomToken,
  safeEqual,
  sha256Hex,
  verifyPassword,
} from './security.js';

const { users, webUiSessions, upstreamCredentials } = schema;
const SESSION_COOKIE = 'scopemcp_session';
const WEB_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_EMAIL_LIMIT = 10;
const LOGIN_GLOBAL_LIMIT = 200;

function createLoginLimiter(now: () => number) {
  type Attempt = { at: number; pending: boolean };
  const byEmail = new Map<string, Attempt[]>();
  let global: Attempt[] = [];
  const prune = (attempts: Attempt[], time: number) =>
    attempts.filter(({ at }) => at > time - LOGIN_WINDOW_MS);
  function retryAfter(attempts: Attempt[], limit: number, time: number) {
    const oldest = attempts[attempts.length - limit];
    return oldest ? Math.max(1, Math.ceil((oldest.at + LOGIN_WINDOW_MS - time) / 1000)) : 0;
  }
  return {
    globalWait() {
      const time = now();
      global = prune(global, time);
      return retryAfter(global, LOGIN_GLOBAL_LIMIT, time);
    },
    tryReserve(email: string) {
      const time = now();
      global = prune(global, time);
      for (const [key, attempts] of byEmail) {
        const latest = attempts.at(-1);
        if (latest && latest.at <= time - LOGIN_WINDOW_MS) byEmail.delete(key);
      }
      const attempts = prune(byEmail.get(email) ?? [], time);
      const wait = Math.max(
        retryAfter(global, LOGIN_GLOBAL_LIMIT, time),
        retryAfter(attempts, LOGIN_EMAIL_LIMIT, time),
      );
      if (wait > 0) return { wait } as const;
      const attempt = { at: time, pending: true };
      global.push(attempt);
      attempts.push(attempt);
      byEmail.set(email, attempts);
      return { attempt } as const;
    },
    succeeded(email: string, attempt: Attempt) {
      global = global.filter((entry) => entry !== attempt);
      const pending = byEmail.get(email)?.filter((entry) => entry.pending && entry !== attempt);
      if (pending?.length) byEmail.set(email, pending);
      else byEmail.delete(email);
    },
  };
}

function loginRateLimited(c: Context, wait: number) {
  c.header('Retry-After', String(wait));
  return c.json({ error: 'rate_limited' }, 429);
}

type HumanSession = Pick<
  typeof webUiSessions.$inferSelect,
  'sessionHash' | 'userId' | 'csrfSecret'
>;
type ControlPlaneEnv = { Variables: { humanSession: HumanSession } };

export function readHumanSession(c: Context, ctx: GatewayContext): HumanSession | null {
  const cookie = getCookie(c, SESSION_COOKIE);
  if (!cookie) return null;
  const sessionHash = sha256Hex(cookie);
  const session = ctx.db
    .select()
    .from(webUiSessions)
    .where(eq(webUiSessions.sessionHash, sessionHash))
    .get();
  if (!session) return null;
  if (session.expiresAt <= ctx.now()) {
    ctx.db.delete(webUiSessions).where(eq(webUiSessions.sessionHash, sessionHash)).run();
    return null;
  }
  return { sessionHash, userId: session.userId, csrfSecret: session.csrfSecret };
}

function createHumanSession(c: Context, ctx: GatewayContext, userId: string) {
  const token = randomToken();
  ctx.db
    .insert(webUiSessions)
    .values({
      sessionHash: sha256Hex(token),
      userId,
      csrfSecret: randomToken(),
      expiresAt: ctx.now() + WEB_SESSION_TTL_MS,
    })
    .run();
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

function credentials(body: Record<string, unknown>) {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (
    !email.includes('@') ||
    email.length > 254 ||
    password.length < 12 ||
    password.length > 1024
  ) {
    return null;
  }
  return { email, password };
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
  const limiter = createLoginLimiter(ctx.now);
  const hasUsers = () => Boolean(ctx.db.select({ id: users.id }).from(users).limit(1).get());
  const requireSession = requireHumanSession(ctx, { csrf: false });

  api.get('/api/setup', (c) => c.json({ required: !hasUsers() }));

  api.post('/api/setup', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (hasUsers()) return c.json({ error: 'setup_completed' }, 409);
    const { body, response } = await readJson(c);
    if (response) return response;
    const input = credentials(body);
    if (!input) return c.json({ error: 'invalid_request' }, 400);

    const passwordHash = await hashPassword(input.password);
    const user = ctx.db.transaction(
      (tx) => {
        if (tx.select({ id: users.id }).from(users).limit(1).get()) return null;
        const user = { id: randomUUID(), email: input.email };
        tx.insert(users)
          .values({ ...user, passwordHash, createdAt: ctx.now() })
          .run();
        return user;
      },
      { behavior: 'immediate' },
    );

    if (!user) return c.json({ error: 'setup_completed' }, 409);
    createHumanSession(c, ctx, user.id);
    return c.json({ user }, 201);
  });

  api.post('/api/login', async (c) => {
    c.header('Cache-Control', 'no-store');
    const globalWait = limiter.globalWait();
    if (globalWait > 0) return loginRateLimited(c, globalWait);
    const { body, response } = await readJson(c);
    if (response) return response;
    const input = credentials(body);
    if (!input) return c.json({ error: 'invalid_credentials' }, 401);
    // Reserve before asynchronous password verification to bound concurrent scrypt calls.
    const { wait, attempt } = limiter.tryReserve(input.email);
    if (!attempt) return loginRateLimited(c, wait);
    const user = ctx.db.select().from(users).where(eq(users.email, input.email)).get();
    const valid = await verifyPassword(
      input.password,
      user?.passwordHash ?? (await DUMMY_PASSWORD_HASH()),
    );
    attempt.pending = false;
    if (!user || !valid) return c.json({ error: 'invalid_credentials' }, 401);
    limiter.succeeded(input.email, attempt);
    createHumanSession(c, ctx, user.id);
    return c.json({ user: { id: user.id, email: user.email } });
  });

  api.get('/api/session', requireSession, (c) => {
    const { userId, csrfSecret } = c.get('humanSession');
    const user = ctx.db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!user) return c.json({ error: 'unauthenticated' }, 401);
    return c.json({ user, csrfToken: csrfSecret });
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
