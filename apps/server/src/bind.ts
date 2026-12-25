import { randomUUID } from 'node:crypto';
import {
  type Database,
  isPlainObject,
  type SessionBinding,
  schema,
  validateSelector,
} from '@scopemcp/core';
import { and, count, eq, gt, isNull, lte } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import type { GatewayContext } from './app.js';
import { adapterStatuses, readJson, requireHumanSession } from './control-plane.js';
import { randomToken, sha256Hex } from './security.js';

const { approvalRequests, bindTickets, sessionScopeRules, workSessions } = schema;
export const BIND_TICKET_TTL_MS = 15 * 60 * 1000;
export const BIND_TICKET_CONVERSATION_LIMIT = 10;
export const BIND_TICKET_USER_ACTIVE_LIMIT = 50;

export function issueBindTicket(ctx: GatewayContext, userId: string, binding: SessionBinding) {
  return ctx.db.transaction(
    (tx) => {
      const now = ctx.now();
      tx.delete(bindTickets).where(lte(bindTickets.expiresAt, now)).run();
      const forUser = and(eq(bindTickets.userId, userId), gt(bindTickets.expiresAt, now));
      // The TTL equals the issuance window, so unexpired rows count even after use.
      const conversation = tx
        .select({ total: count() })
        .from(bindTickets)
        .where(
          and(
            forUser,
            eq(bindTickets.bindingKind, binding.bindingKind),
            eq(bindTickets.externalKey, binding.externalKey),
          ),
        )
        .get();
      if ((conversation?.total ?? 0) >= BIND_TICKET_CONVERSATION_LIMIT)
        return { error: 'RATE_LIMITED' } as const;

      const active = tx
        .select({ total: count() })
        .from(bindTickets)
        .where(and(forUser, isNull(bindTickets.usedAt)))
        .get();
      if ((active?.total ?? 0) >= BIND_TICKET_USER_ACTIVE_LIMIT)
        return { error: 'RATE_LIMITED' } as const;

      const token = randomToken();
      const expiresAt = now + BIND_TICKET_TTL_MS;
      tx.insert(bindTickets)
        .values({ ticketHash: sha256Hex(token), userId, ...binding, usedAt: null, expiresAt })
        .run();
      return {
        setupUrl: `${ctx.publicBaseUrl}/ui/bind?ticket=${encodeURIComponent(token)}`,
        expiresAt,
      };
    },
    { behavior: 'immediate' },
  );
}

function checkTicket(db: Pick<Database, 'select'>, token: unknown, userId: string, now: number) {
  const invalid = { status: 404, error: 'invalid_ticket' } as const;
  if (typeof token !== 'string' || token.length < 1 || token.length > 128) return invalid;
  const row = db
    .select()
    .from(bindTickets)
    .where(eq(bindTickets.ticketHash, sha256Hex(token)))
    .get();
  if (!row || row.userId !== userId) return invalid;
  if (row.usedAt !== null) return { status: 410, error: 'ticket_used' } as const;
  if (row.expiresAt <= now) return { status: 410, error: 'ticket_expired' } as const;
  return { row };
}

export function parseRules(input: unknown[], selectorSchema: Record<string, unknown>) {
  const rules: { selector: Record<string, unknown>; displayLabel: string }[] = [];
  const seen = new Set<string>();
  for (const rule of input) {
    if (
      !isPlainObject(rule) ||
      !isPlainObject(rule.selector) ||
      !validateSelector(selectorSchema, rule.selector) ||
      typeof rule.selector.resourceId !== 'string'
    ) {
      return null;
    }
    const { selector, displayLabel = rule.selector.resourceId } = rule;
    if (typeof displayLabel !== 'string' || displayLabel.length > 200) return null;
    const resourceId = rule.selector.resourceId.toLowerCase();
    if (seen.has(resourceId)) return null;
    seen.add(resourceId);
    rules.push({ selector: { ...selector, resourceId }, displayLabel });
  }
  return rules;
}

export function parseSessionRules(ctx: GatewayContext, body: Record<string, unknown>) {
  const adapter = typeof body.adapterId === 'string' ? ctx.adapters.get(body.adapterId) : undefined;
  if (!adapter || !Array.isArray(body.rules) || body.rules.length < 1 || body.rules.length > 100) {
    return { error: 'invalid_request' } as const;
  }
  const rules = parseRules(body.rules, adapter.manifest.selectorSchema);
  if (!rules) return { error: 'invalid_selector' } as const;
  return { adapterId: adapter.manifest.id, rules };
}

export async function browseAdapterScope(
  c: Context,
  ctx: GatewayContext,
  userId: string,
  adapterId: unknown,
  url: unknown,
) {
  const adapter = typeof adapterId === 'string' ? ctx.adapters.get(adapterId) : undefined;
  if (!adapter) return c.json({ error: 'invalid_request' }, 400);
  try {
    const upstream = ctx.upstream.transport.scopedInvoker({
      adapter,
      userId,
      allowedActions: ['read'],
    });
    return c.json(await adapter.browseScope(upstream, { url }));
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_SCOPE_INPUT') {
      return c.json({ error: 'invalid_request' }, 400);
    }
    return c.json({ error: 'not_found' }, 404);
  }
}

export function replaceSessionRules(
  tx: Pick<Database, 'update' | 'delete' | 'insert'>,
  {
    userId,
    sessionId,
    adapterId,
    rules,
    now,
    addedVia,
  }: {
    userId: string;
    sessionId: string;
    adapterId: string;
    rules: NonNullable<ReturnType<typeof parseRules>>;
    now: number;
    addedVia: 'initial_bind' | 'ui_edit';
  },
) {
  tx.update(approvalRequests)
    .set({ status: 'EXPIRED', decidedAt: now })
    .where(
      and(
        eq(approvalRequests.sessionId, sessionId),
        eq(approvalRequests.userId, userId),
        eq(approvalRequests.status, 'PENDING'),
      ),
    )
    .run();
  tx.delete(sessionScopeRules)
    .where(and(eq(sessionScopeRules.sessionId, sessionId), eq(sessionScopeRules.userId, userId)))
    .run();
  tx.insert(sessionScopeRules)
    .values(
      rules.map((rule): typeof sessionScopeRules.$inferInsert => ({
        ...rule,
        id: randomUUID(),
        userId,
        sessionId,
        adapterId,
        selectorType: 'hierarchy',
        actions: ['read'],
        addedVia,
        createdAt: now,
      })),
    )
    .run();
}

export function registerBindRoutes(app: Hono, ctx: GatewayContext) {
  const api = new Hono();
  const requireSession = requireHumanSession(ctx, { csrf: false });
  const requireCsrf = requireHumanSession(ctx, { csrf: true });

  api.get('/api/bind', requireSession, (c) => {
    const { userId } = c.get('humanSession');
    const ticket = checkTicket(ctx.db, c.req.query('ticket'), userId, ctx.now());
    if (!('row' in ticket) || !ticket.row) return c.json({ error: ticket.error }, ticket.status);
    return c.json({ expiresAt: ticket.row.expiresAt, adapters: adapterStatuses(ctx, userId) });
  });

  api.post('/api/bind/browse', requireCsrf, async (c) => {
    const { body, response } = await readJson(c);
    if (response) return response;
    const adapter =
      typeof body.adapterId === 'string' ? ctx.adapters.get(body.adapterId) : undefined;
    if (!adapter) return c.json({ error: 'invalid_request' }, 400);

    const { userId } = c.get('humanSession');
    const ticket = checkTicket(ctx.db, body.ticket, userId, ctx.now());
    if (!('row' in ticket) || !ticket.row) return c.json({ error: ticket.error }, ticket.status);
    return browseAdapterScope(c, ctx, userId, adapter.manifest.id, body.url);
  });

  api.post('/api/bind', requireCsrf, async (c) => {
    const { body, response } = await readJson(c);
    if (response) return response;
    const parsed = parseSessionRules(ctx, body);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);
    const { adapterId, rules } = parsed;

    const { userId } = c.get('humanSession');
    const result = ctx.db.transaction(
      (tx) => {
        const now = ctx.now();
        const ticket = checkTicket(tx, body.ticket, userId, now);
        if (!('row' in ticket) || !ticket.row) return ticket;
        const { ticketHash, bindingKind, externalKey } = ticket.row;
        const consumed = tx
          .update(bindTickets)
          .set({ usedAt: now })
          .where(
            and(
              eq(bindTickets.ticketHash, ticketHash),
              isNull(bindTickets.usedAt),
              eq(bindTickets.userId, userId),
            ),
          )
          .run();
        if (consumed.changes !== 1) return { status: 410, error: 'ticket_used' } as const;

        const { id: sessionId } = tx
          .insert(workSessions)
          .values({
            id: randomUUID(),
            userId,
            label:
              bindingKind === 'openai_session' ? 'ChatGPT conversation' : 'Claude conversation',
            bindingKind,
            externalKey,
            status: 'active',
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [workSessions.userId, workSessions.bindingKind, workSessions.externalKey],
            set: { status: 'active', updatedAt: now },
          })
          .returning({ id: workSessions.id })
          .get();

        replaceSessionRules(tx, {
          userId,
          sessionId,
          adapterId,
          rules,
          now,
          addedVia: 'initial_bind',
        });
        return { ruleCount: rules.length, sessionId };
      },
      { behavior: 'immediate' },
    );
    if (!('ruleCount' in result)) return c.json({ error: result.error }, result.status);
    ctx.sessionCaps.clear(result.sessionId);
    return c.json({ ok: true, ruleCount: result.ruleCount });
  });

  app.route('/', api);
}
