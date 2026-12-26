import { randomUUID } from 'node:crypto';
import { isProfileSlug, schema, writeAuditLog } from '@scopemcp/core';
import { and, eq } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import type { GatewayContext } from './app.js';
import {
  browseAdapterScope,
  checkPreparedSave,
  parseSessionRules,
  prepareRuleSave,
  replaceSessionRules,
  saveFailure,
  storedRules,
} from './bind.js';
import { readJson, rejectBearer, requireHumanSession } from './control-plane.js';
import { profileResource } from './oauth.js';

const { workSessions } = schema;

function ownedSession(userId: string, id: string) {
  return and(eq(workSessions.userId, userId), eq(workSessions.id, id));
}

function ownedSignedSession(userId: string, id: string) {
  return and(ownedSession(userId, id), eq(workSessions.bindingKind, 'signed_token'));
}

export function registerFallbackSessionRoutes(app: Hono, ctx: GatewayContext) {
  const api = new Hono();
  const requireCsrf = requireHumanSession(ctx, { csrf: true });
  const { db, now, upstream } = ctx;

  api.post('/api/sessions/browse', rejectBearer, requireCsrf, async (c) => {
    const { body, response } = await readJson(c);
    if (response) return response;
    return browseAdapterScope(c, ctx, c.get('humanSession').userId, body.adapterId, body.url);
  });

  async function createSession(c: Context, profile: boolean) {
    const { body, response } = await readJson(c);
    if (response) return response;
    const slug = profile ? body.slug : null;
    if (profile && !isProfileSlug(slug)) return c.json({ error: 'invalid_slug' }, 400);

    const label =
      body.label === undefined
        ? typeof slug === 'string'
          ? slug
          : 'Signed session'
        : typeof body.label === 'string'
          ? body.label.trim()
          : '';
    if (!label || label.length > 200) return c.json({ error: 'invalid_request' }, 400);
    const parsed = parseSessionRules(ctx, body);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);

    const { userId } = c.get('humanSession');
    // A new session has no stored grants, so every Drive rule is verified live (D12).
    const prepared = await prepareRuleSave(ctx, userId, parsed, []);
    if ('error' in prepared) return saveFailure(c, prepared);
    const id = randomUUID();
    const created = db.transaction(
      (tx) => {
        const stale = checkPreparedSave(tx, userId, undefined, prepared);
        if (stale) return stale;
        const ts = now();
        const result = tx
          .insert(workSessions)
          .values({
            id,
            userId,
            label,
            bindingKind: profile ? 'profile_url' : 'signed_token',
            externalKey: typeof slug === 'string' ? slug : id,
            status: 'active',
            createdAt: ts,
            updatedAt: ts,
          })
          .onConflictDoNothing({
            target: [workSessions.userId, workSessions.bindingKind, workSessions.externalKey],
          })
          .run();
        if (!result.changes) return { status: 409, error: 'slug_taken' } as const;
        replaceSessionRules(tx, {
          userId,
          sessionId: id,
          prepared,
          now: ts,
          addedVia: 'initial_bind',
        });
        return null;
      },
      { behavior: 'immediate' },
    );

    if (created) return saveFailure(c, created);
    const common = { id, label, ruleCount: parsed.rules.length };
    if (typeof slug === 'string') {
      return c.json({ ...common, slug, mcpUrl: profileResource(ctx, slug) }, 201);
    }
    return c.json({ ...common, sessionToken: upstream.sessionTokens.sign(userId, id) }, 201);
  }

  api.post('/api/profiles', rejectBearer, requireCsrf, (c) => createSession(c, true));
  api.post('/api/signed-sessions', rejectBearer, requireCsrf, (c) => createSession(c, false));

  api.post('/api/sessions/:id/rules', rejectBearer, requireCsrf, async (c) => {
    const { body, response } = await readJson(c);
    if (response) return response;
    const parsed = parseSessionRules(ctx, body);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);
    const { userId } = c.get('humanSession');
    const sessionId = c.req.param('id');
    const owner = ownedSession(userId, sessionId);
    const editable = (row: { bindingKind: string } | undefined) =>
      row?.bindingKind === 'signed_token' || row?.bindingKind === 'profile_url';
    // Check ownership and binding kind before any upstream verification.
    if (
      !editable(
        db.select({ bindingKind: workSessions.bindingKind }).from(workSessions).where(owner).get(),
      )
    ) {
      return c.json({ error: 'not_found' }, 404);
    }
    const prepared = await prepareRuleSave(ctx, userId, parsed, storedRules(db, userId, sessionId));
    if ('error' in prepared) return saveFailure(c, prepared);
    const updated = db.transaction(
      (tx) => {
        const row = tx
          .select({ bindingKind: workSessions.bindingKind })
          .from(workSessions)
          .where(owner)
          .get();
        if (!editable(row)) return { status: 404, error: 'not_found' } as const;
        const stale = checkPreparedSave(tx, userId, sessionId, prepared);
        if (stale) return stale;
        const ts = now();
        replaceSessionRules(tx, { userId, sessionId, prepared, now: ts, addedVia: 'ui_edit' });
        tx.update(workSessions).set({ status: 'active', updatedAt: ts }).where(owner).run();
        return null;
      },
      { behavior: 'immediate' },
    );
    if (updated) return saveFailure(c, updated);
    ctx.sessionCaps.clear(sessionId);
    return c.json({ ok: true, ruleCount: parsed.rules.length });
  });

  api.get('/api/sessions/:id/token', rejectBearer, requireCsrf, (c) => {
    const { userId } = c.get('humanSession');
    const id = c.req.param('id');
    const row = db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(ownedSignedSession(userId, id))
      .get();
    if (!row) return c.json({ error: 'not_found' }, 404);
    return c.json({ sessionToken: upstream.sessionTokens.sign(userId, row.id) });
  });

  api.post('/api/sessions/:id/reset-client', rejectBearer, requireCsrf, (c) => {
    const { userId } = c.get('humanSession');
    const id = c.req.param('id');
    const reset = db.transaction(
      (tx) => {
        const ts = now();
        const result = tx
          .update(workSessions)
          .set({ externalKey: id, updatedAt: ts })
          .where(ownedSignedSession(userId, id))
          .run();
        if (result.changes !== 1) return false;
        writeAuditLog(tx, {
          ts,
          userId,
          sessionId: id,
          adapterId: 'gateway',
          tool: 'session_reset_client',
          action: 'admin',
          decision: 'REVOKED',
          reasonCode: 'CLIENT_BINDING_RESET',
          latencyMs: null,
        });
        return true;
      },
      { behavior: 'immediate' },
    );
    if (!reset) return c.json({ error: 'not_found' }, 404);
    ctx.sessionCaps.clear(id);
    return c.json({ ok: true });
  });

  app.route('/', api);
}
