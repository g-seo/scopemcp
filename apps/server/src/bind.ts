import { randomUUID } from 'node:crypto';
import {
  type Database,
  isPlainObject,
  type SessionBinding,
  schema,
  validateSelector,
} from '@scopemcp/core';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import type { GatewayContext } from './app.js';
import { adapterStatuses, readJson, requireHumanSession } from './control-plane.js';
import { randomToken, sha256Hex } from './security.js';

const { bindTickets, sessionScopeRules, workSessions } = schema;
export const BIND_TICKET_TTL_MS = 15 * 60 * 1000;

export function issueBindTicket(ctx: GatewayContext, userId: string, binding: SessionBinding) {
  const token = randomToken();
  const expiresAt = ctx.now() + BIND_TICKET_TTL_MS;
  ctx.db
    .insert(bindTickets)
    .values({
      ticketHash: sha256Hex(token),
      userId,
      ...binding,
      usedAt: null,
      expiresAt,
    })
    .run();
  return {
    setupUrl: `${ctx.publicBaseUrl}/ui/bind?ticket=${encodeURIComponent(token)}`,
    expiresAt,
  };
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
    try {
      const upstream = ctx.upstream.transport.scopedInvoker({
        adapter,
        userId,
        allowedActions: ['read'],
      });
      return c.json(await adapter.browseScope(upstream, { url: body.url }));
    } catch (error) {
      if (error instanceof Error && error.message === 'INVALID_SCOPE_INPUT') {
        return c.json({ error: 'invalid_request' }, 400);
      }
      return c.json({ error: 'not_found' }, 404);
    }
  });

  api.post('/api/bind', requireCsrf, async (c) => {
    const { body, response } = await readJson(c);
    if (response) return response;
    const adapter =
      typeof body.adapterId === 'string' ? ctx.adapters.get(body.adapterId) : undefined;
    if (
      !adapter ||
      !Array.isArray(body.rules) ||
      body.rules.length < 1 ||
      body.rules.length > 100
    ) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const rules = parseRules(body.rules, adapter.manifest.selectorSchema);
    if (!rules) return c.json({ error: 'invalid_selector' }, 400);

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
            label: 'Claude conversation',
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

        tx.delete(sessionScopeRules)
          .where(
            and(eq(sessionScopeRules.sessionId, sessionId), eq(sessionScopeRules.userId, userId)),
          )
          .run();
        tx.insert(sessionScopeRules)
          .values(
            rules.map((rule): typeof sessionScopeRules.$inferInsert => ({
              ...rule,
              id: randomUUID(),
              userId,
              sessionId,
              adapterId: adapter.manifest.id,
              selectorType: 'hierarchy',
              actions: ['read'],
              addedVia: 'initial_bind',
              createdAt: now,
            })),
          )
          .run();
        return { ruleCount: rules.length };
      },
      { behavior: 'immediate' },
    );
    if (!('ruleCount' in result)) return c.json({ error: result.error }, result.status);
    return c.json({ ok: true, ruleCount: result.ruleCount });
  });

  app.route('/', api);
}
