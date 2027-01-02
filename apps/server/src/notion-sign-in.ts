import { randomUUID } from 'node:crypto';
import {
  accountKeyHash,
  asRecord,
  type Database,
  normalizeNotionId,
  type PendingAuthorization,
  schema,
  type UpstreamCredentials,
  UpstreamOAuthStateError,
} from '@scopemcp/core';
import { and, asc, count, eq, isNotNull, isNull, lte } from 'drizzle-orm';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { GatewayContext } from './app.js';
import { insertHumanSession, readJson, setSessionCookie } from './control-plane.js';
import { pageHead } from './page-style.js';
import { constantTimeEqual, randomToken, sha256Hex } from './security.js';
import { mcpEndpointFor } from './upstream.js';

const { instanceSettings, setupCodeFailures, signInStates, users, webUiSessions } = schema;
export const SETUP_CODE_WINDOW_MS = 15 * 60 * 1000;
export const SETUP_CODE_MAX_FAILURES = 10;
const SIGN_IN_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_SIGN_INS = 100;
const BINDING_COOKIE = 'scopemcp_signin';
const CALLBACK = '/api/auth/notion/callback';
const VAULT_CONTEXT = 'sign_in:notion';

type SignInState = {
  mode: 'setup' | 'sign_in';
  next: string;
  pending: PendingAuthorization;
};

export function hasLinkedOwner(db: Pick<Database, 'select'>): boolean {
  return Boolean(
    db.select({ id: users.id }).from(users).where(isNotNull(users.notionUserIdHash)).get(),
  );
}

export class NotionOwnerMismatchError extends Error {}

export async function notionPersonHash(
  ctx: GatewayContext,
  credentials: UpstreamCredentials,
): Promise<string> {
  const result = asRecord(
    await ctx.upstream.transport.callToolWithCredentials(
      credentials,
      'notion',
      'notion-get-self',
      {},
    ),
  );
  let identity = asRecord(result?.structuredContent);
  if ((!identity || !('user' in identity)) && Array.isArray(result?.content)) {
    const content = result?.content;
    const entry = content.length === 1 ? asRecord(content[0]) : null;
    if (entry?.type !== 'text' || typeof entry.text !== 'string') {
      throw new Error('Invalid Notion identity response');
    }
    identity = asRecord(JSON.parse(entry.text));
  }
  if (!identity) throw new Error('Invalid Notion identity response');

  const user = asRecord(identity.user);
  const compact =
    user?.type === 'person' && typeof user.id === 'string' && normalizeNotionId(user.id);
  if (!compact) throw new NotionOwnerMismatchError('A Notion person is required');
  const canonical = [
    compact.slice(0, 8),
    compact.slice(8, 12),
    compact.slice(12, 16),
    compact.slice(16, 20),
    compact.slice(20),
  ].join('-');
  return accountKeyHash(canonical);
}

function safeNext(value: unknown, base: string): string {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.startsWith('/\\') ||
    Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    return '/ui/';
  const url = URL.parse(value, base);
  if (url?.origin === base && (url.pathname === '/authorize' || url.pathname.startsWith('/ui/'))) {
    return url.pathname + url.search;
  }
  return '/ui/';
}

function queueFull(db: Pick<Database, 'select'>): boolean {
  const row = db.select({ total: count() }).from(signInStates).get();
  return (row?.total ?? 0) >= MAX_PENDING_SIGN_INS;
}

function callbackError(c: Context, status: 400 | 403 | 409 | 502) {
  const message = {
    400: 'The sign-in request is invalid or expired.',
    403: 'Use the Notion person account linked to ScopeMCP.',
    409: 'Set up ScopeMCP before signing in.',
    502: 'ScopeMCP could not verify your Notion sign-in.',
  }[status];
  return c.html(
    `<!doctype html><html lang="en"><head>${pageHead('ScopeMCP sign-in')}</head><body>
    <main class="card"><h1>Sign in with Notion</h1><p>${message}</p>
    <a href="/ui/login">Return to sign-in</a></main></body></html>`,
    status,
  );
}

export function registerNotionSignIn(app: Hono, ctx: GatewayContext) {
  const {
    db,
    upstream: { connector, vault },
  } = ctx;
  const cookieOptions = {
    path: CALLBACK,
    httpOnly: true,
    sameSite: 'Lax' as const,
    secure: ctx.publicBaseUrl.startsWith('https:'),
  };

  async function beginSignIn(c: Context, mode: SignInState['mode'], next: unknown) {
    db.delete(signInStates).where(lte(signInStates.expiresAt, ctx.now())).run();
    if (queueFull(db)) return c.json({ error: 'rate_limited' }, 429);

    const endpoint = mcpEndpointFor(ctx, 'notion');
    const authSpec = ctx.adapters.get('notion')?.manifest.authSpec;
    if (!endpoint || authSpec?.kind !== 'oauth21_dcr') {
      return c.json({ error: 'upstream_unavailable' }, 502);
    }
    let authorization: Awaited<ReturnType<typeof connector.prepareAuthorization>>;
    try {
      authorization = await connector.prepareAuthorization({
        mcpEndpoint: endpoint,
        redirectUri: ctx.publicBaseUrl + CALLBACK,
        scopes: authSpec.scopes,
        auth: { kind: 'oauth21_dcr' },
      });
    } catch {
      return c.json({ error: 'upstream_unavailable' }, 502);
    }

    const { authorizationUrl, state, pending } = authorization;
    const binding = randomToken();
    const now = ctx.now();
    const { keyId, blob } = vault.encrypt('', VAULT_CONTEXT, {
      mode,
      next: safeNext(next, ctx.publicBaseUrl),
      pending,
    } satisfies SignInState);
    const accepted = db.transaction(
      (tx) => {
        if (queueFull(tx)) return false;
        tx.insert(signInStates)
          .values({
            stateHash: sha256Hex(state),
            browserHash: sha256Hex(binding),
            keyId,
            encryptedBlob: blob,
            expiresAt: now + SIGN_IN_STATE_TTL_MS,
            createdAt: now,
          })
          .run();
        return true;
      },
      { behavior: 'immediate' },
    );
    if (!accepted) return c.json({ error: 'rate_limited' }, 429);

    setCookie(c, BINDING_COOKIE, binding, {
      ...cookieOptions,
      maxAge: SIGN_IN_STATE_TTL_MS / 1000,
    });
    return c.json({ authorizationUrl });
  }

  app.get('/api/setup', (c) => {
    c.header('Cache-Control', 'no-store');
    const required = !hasLinkedOwner(db);
    return c.json({
      required,
      setupCodeConfigured: Boolean(ctx.setupCode),
      link: required && Boolean(db.select({ id: users.id }).from(users).get()),
    });
  });

  app.post('/api/setup', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (hasLinkedOwner(db)) {
      db.delete(setupCodeFailures).run();
      return c.json({ error: 'setup_completed' }, 409);
    }
    const { setupCode } = ctx;
    if (!setupCode) {
      return c.json(
        {
          error: 'setup_code_not_configured',
          message:
            'Setup is unavailable until the operator sets the SETUP_CODE secret (16 to 512 printable ASCII characters without whitespace).',
        },
        503,
      );
    }
    const { body, response } = await readJson(c);
    if (response) return response;

    const now = ctx.now();
    const result = db.transaction(
      (tx) => {
        if (hasLinkedOwner(tx)) {
          tx.delete(setupCodeFailures).run();
          return { status: 409 } as const;
        }
        tx.delete(setupCodeFailures)
          .where(lte(setupCodeFailures.failedAt, now - SETUP_CODE_WINDOW_MS))
          .run();
        const failures = tx
          .select()
          .from(setupCodeFailures)
          .orderBy(asc(setupCodeFailures.failedAt))
          .limit(SETUP_CODE_MAX_FAILURES)
          .all();
        if (failures.length >= SETUP_CODE_MAX_FAILURES && failures[0]) {
          return {
            status: 429,
            wait: Math.ceil((failures[0].failedAt + SETUP_CODE_WINDOW_MS - now) / 1000),
          } as const;
        }
        if (
          !constantTimeEqual(typeof body.setupCode === 'string' ? body.setupCode : '', setupCode)
        ) {
          tx.insert(setupCodeFailures).values({ failedAt: now }).run();
          return { status: 403 } as const;
        }
        return { status: 200 } as const;
      },
      { behavior: 'immediate' },
    );
    if (result.status === 409) return c.json({ error: 'setup_completed' }, 409);
    if (result.status === 403) return c.json({ error: 'invalid_setup_code' }, 403);
    if (result.status === 429) {
      c.header('Retry-After', String(result.wait));
      return c.json({ error: 'rate_limited' }, 429);
    }
    return beginSignIn(c, 'setup', body.next);
  });

  app.post('/api/sign-in', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!hasLinkedOwner(db)) return c.json({ error: 'setup_required' }, 409);
    const { body, response } = await readJson(c);
    if (response) return response;
    return beginSignIn(c, 'sign_in', body.next);
  });

  app.get(CALLBACK, async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const query = new URL(c.req.url).searchParams;
    const codes = query.getAll('code');
    const states = query.getAll('state');
    const issuers = query.getAll('iss');
    const binding = getCookie(c, BINDING_COOKIE);
    if (
      query.has('error') ||
      codes.length !== 1 ||
      !codes[0] ||
      states.length !== 1 ||
      !states[0] ||
      issuers.length > 1 ||
      !binding
    ) {
      return callbackError(c, 400);
    }
    // A callback from another browser cannot consume the legitimate browser's state.
    const row = db
      .delete(signInStates)
      .where(
        and(
          eq(signInStates.stateHash, sha256Hex(states[0])),
          eq(signInStates.browserHash, sha256Hex(binding)),
        ),
      )
      .returning()
      .get();
    if (!row) return callbackError(c, 400);
    deleteCookie(c, BINDING_COOKIE, cookieOptions);
    if (row.expiresAt <= ctx.now()) return callbackError(c, 400);

    let state: SignInState;
    let credentials: UpstreamCredentials;
    let hash: string;
    try {
      state = vault.decrypt('', VAULT_CONTEXT, row.keyId, row.encryptedBlob) as SignInState;
      // Bind first setup to the origin used for Notion's redirect URI.
      if (state.mode === 'setup' && state.pending.redirectUri !== ctx.publicBaseUrl + CALLBACK) {
        return callbackError(c, 400);
      }
      credentials = await connector.exchangeAuthorization(state.pending, {
        code: codes[0],
        iss: issuers[0],
      });
      hash = await notionPersonHash(ctx, credentials);
    } catch (error) {
      if (error instanceof NotionOwnerMismatchError) return callbackError(c, 403);
      if (error instanceof UpstreamOAuthStateError) return callbackError(c, 400);
      return callbackError(c, 502);
    }

    const now = ctx.now();
    if (row.expiresAt <= now) return callbackError(c, 400);
    const result = db.transaction(
      (tx) => {
        const linked = tx.select().from(users).where(isNotNull(users.notionUserIdHash)).get();
        if (linked && linked.notionUserIdHash !== hash) return { status: 403 } as const;
        if (!linked && state.mode !== 'setup') return { status: 409 } as const;
        const pin = ctx.pinOriginOnSetup ? tx.select().from(instanceSettings).get() : undefined;
        if (ctx.pinOriginOnSetup && (pin ? pin.publicOrigin !== ctx.publicBaseUrl : linked)) {
          return { status: 409 } as const;
        }
        let userId = linked?.id;
        if (!userId) {
          const legacy = tx
            .select({ id: users.id })
            .from(users)
            .where(isNull(users.notionUserIdHash))
            .orderBy(asc(users.createdAt), asc(users.id))
            .get();
          if (legacy) {
            const updated = tx
              .update(users)
              .set({ notionUserIdHash: hash, passwordHash: null, email: null })
              .where(and(eq(users.id, legacy.id), isNull(users.notionUserIdHash)))
              .returning()
              .all();
            if (updated.length !== 1) return { status: 409 } as const;
            userId = legacy.id;
            tx.delete(webUiSessions).where(eq(webUiSessions.userId, userId)).run();
          } else {
            userId = randomUUID();
            tx.insert(users).values({ id: userId, notionUserIdHash: hash, createdAt: now }).run();
          }
          tx.delete(setupCodeFailures).run();
        }
        if (ctx.pinOriginOnSetup && !pin) {
          tx.insert(instanceSettings)
            .values({ id: 1, publicOrigin: ctx.publicBaseUrl, pinnedAt: now })
            .run();
        }
        vault.saveCredentials(userId, 'notion', credentials, now);
        return { token: insertHumanSession(tx, userId, now) };
      },
      { behavior: 'immediate' },
    );

    if (result.status !== undefined) return callbackError(c, result.status);
    setSessionCookie(c, ctx, result.token);
    return c.redirect(state.next);
  });
}
