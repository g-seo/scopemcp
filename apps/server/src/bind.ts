import { randomUUID } from 'node:crypto';
import {
  type AdapterRegistry,
  consumeBindTicket,
  type Database,
  isPlainObject,
  type SessionBinding,
  SessionResolver,
  schema,
  type UpstreamAccountPin,
  validateSelector,
} from '@scopemcp/core';
import { and, count, eq, gt, isNull, lte, notInArray } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import type { GatewayContext } from './app.js';
import {
  adapterConfigured,
  adapterStatuses,
  isAdapterAvailable,
  readJson,
  rejectBearer,
  requireHumanSession,
} from './control-plane.js';
import { GDRIVE, isExcludedDriveId, pinnedDriveInvoker, verifyDriveGrants } from './drive.js';
import { allowedSummary } from './scope-approval.js';
import { randomToken, sha256Hex } from './security.js';

type ScopeAdapter = NonNullable<ReturnType<AdapterRegistry['get']>>;

const { approvalRequests, bindTickets, sessionScopeRules, workSessions } = schema;
export const BIND_TICKET_TTL_MS = 15 * 60 * 1000;
export const BIND_TICKET_CONVERSATION_LIMIT = 10;
export const BIND_TICKET_USER_ACTIVE_LIMIT = 50;

export function bindSetupUrl(ctx: GatewayContext, token: string) {
  return `${ctx.publicBaseUrl}/ui/bind?ticket=${encodeURIComponent(token)}`;
}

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
        token,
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

export interface ParsedRule {
  adapterId: string;
  selector: Record<string, unknown>;
  displayLabel: string;
}

/**
 * Validates one rule against its own adapter's selector schema. Only Notion IDs (UUIDs) are
 * lowercased. Drive IDs keep their exact case, and the 'root' alias and recognized token
 * formats are rejected (D7, D10).
 */
export function parseRule(adapter: ScopeAdapter, rule: unknown): ParsedRule | null {
  const adapterId = adapter.manifest.id;
  if (
    !isPlainObject(rule) ||
    !isPlainObject(rule.selector) ||
    !validateSelector(adapter.manifest.selectorSchema, rule.selector) ||
    typeof rule.selector.resourceId !== 'string'
  ) {
    return null;
  }
  const { selector, displayLabel = rule.selector.resourceId } = rule;
  if (typeof displayLabel !== 'string' || displayLabel.length > 200) return null;
  let resourceId = rule.selector.resourceId;
  if (adapterId === 'notion') resourceId = resourceId.toLowerCase();
  else if (adapterId === GDRIVE && isExcludedDriveId(resourceId)) return null;
  return { adapterId, selector: { ...selector, resourceId }, displayLabel };
}

export type ParsedRuleSet =
  | { mode: 'unified'; rules: ParsedRule[] }
  | { mode: 'legacy'; adapterId: string; rules: ParsedRule[] };

/**
 * Parses a unified { rules: [{ adapterId, selector, displayLabel? }] } payload, which replaces
 * the whole session, or a legacy { adapterId, rules } payload, which replaces only that
 * adapter's rules (D3, D6). Duplicates are detected per adapter, so identical IDs of distinct
 * adapters and case-distinct Drive IDs are allowed.
 */
export function parseSessionRules(
  ctx: GatewayContext,
  body: Record<string, unknown>,
): ParsedRuleSet | { error: 'invalid_request' | 'invalid_selector' } {
  const legacy = body.adapterId !== undefined;
  const legacyAdapter =
    typeof body.adapterId === 'string' ? ctx.adapters.get(body.adapterId) : undefined;
  if (
    (legacy && !legacyAdapter) ||
    !Array.isArray(body.rules) ||
    body.rules.length < 1 ||
    body.rules.length > 100
  ) {
    return { error: 'invalid_request' };
  }
  const rules: ParsedRule[] = [];
  const seen = new Set<string>();
  for (const rule of body.rules) {
    if (!isPlainObject(rule)) return { error: 'invalid_selector' };
    let adapter: ScopeAdapter | undefined;
    if (legacyAdapter) {
      // Existing fixtures repeat the payload's adapter ID on each rule; a different one conflicts.
      if (rule.adapterId !== undefined && rule.adapterId !== legacyAdapter.manifest.id) {
        return { error: 'invalid_request' };
      }
      adapter = legacyAdapter;
    } else {
      adapter = typeof rule.adapterId === 'string' ? ctx.adapters.get(rule.adapterId) : undefined;
      if (!adapter) return { error: 'invalid_request' };
    }
    const parsed = parseRule(adapter, rule);
    if (!parsed) return { error: 'invalid_selector' };
    const key = JSON.stringify([parsed.adapterId, parsed.selector.resourceId]);
    if (seen.has(key)) return { error: 'invalid_selector' };
    seen.add(key);
    rules.push(parsed);
  }
  return legacyAdapter
    ? { mode: 'legacy', adapterId: legacyAdapter.manifest.id, rules }
    : { mode: 'unified', rules };
}

type StoredRule = typeof sessionScopeRules.$inferSelect;

function sameGrant(row: StoredRule, rule: ParsedRule): boolean {
  const keys = ['resourceId', 'resourceType', 'includeDescendants'] as const;
  return (
    row.adapterId === rule.adapterId &&
    row.displayLabel === rule.displayLabel &&
    Object.keys(row.selector).length === keys.length &&
    Object.keys(rule.selector).length === keys.length &&
    keys.every((key) => row.selector[key] === rule.selector[key])
  );
}

export interface PreparedSave {
  parsed: ParsedRuleSet;
  /** Rules to insert. Every new Drive rule in it was verified live. */
  inserts: ParsedRule[];
  /** Unchanged stored Drive rows kept as they are, including dormant ones (D11). */
  retained: StoredRule[];
  /** The account that verified the new Drive rules, re-checked at commit. */
  pin?: UpstreamAccountPin;
  /** The edited session and its rules as prepared, which must be unchanged at commit. */
  session: SessionSnapshot;
}

export type SaveFailure = { status: 400 | 404 | 409 | 410 | 502; error: string };

/** Reads the stored rules of one owned session, for retention checks. */
export function storedRules(
  db: Pick<Database, 'select'>,
  userId: string,
  sessionId: string | undefined,
): StoredRule[] {
  if (sessionId === undefined) return [];
  return db
    .select()
    .from(sessionScopeRules)
    .where(and(eq(sessionScopeRules.userId, userId), eq(sessionScopeRules.sessionId, sessionId)))
    .all();
}

type SessionSnapshot = {
  sessionId: string | undefined;
  row: string | null;
  rules: string;
};

/** A comparable snapshot of one owned session row and all of its rules. */
function sessionSnapshot(
  db: Pick<Database, 'select'>,
  userId: string,
  sessionId: string | undefined,
): SessionSnapshot & { stored: StoredRule[] } {
  const row =
    sessionId === undefined
      ? undefined
      : db
          .select()
          .from(workSessions)
          .where(and(eq(workSessions.userId, userId), eq(workSessions.id, sessionId)))
          .get();
  const stored = storedRules(db, userId, sessionId);
  return {
    sessionId,
    row: row ? JSON.stringify(row) : null,
    rules: JSON.stringify([...stored].sort((a, b) => a.id.localeCompare(b.id))),
    stored,
  };
}

/**
 * Prepares a rule save outside any transaction (D11, D12). An exact stored Drive grant of the
 * same session is retained without an upstream call. Any other Drive rule needs Google Drive to
 * be configured and active and is verified live under one account pin. New Drive grants are
 * never accepted while Drive is unavailable, so dormant grants cannot be added, relabeled,
 * widened or copied between sessions.
 */
export async function prepareRuleSave(
  ctx: GatewayContext,
  userId: string,
  parsed: ParsedRuleSet,
  sessionId: string | undefined,
): Promise<PreparedSave | SaveFailure> {
  const { stored: existing, ...session } = sessionSnapshot(ctx.db, userId, sessionId);
  const retained: StoredRule[] = [];
  const inserts: ParsedRule[] = [];
  const verify: ParsedRule[] = [];
  for (const rule of parsed.rules) {
    if (rule.adapterId !== GDRIVE) {
      inserts.push(rule);
      continue;
    }
    const match = existing.find((row) => !retained.includes(row) && sameGrant(row, rule));
    if (match) retained.push(match);
    else verify.push(rule);
  }
  let pin: UpstreamAccountPin | undefined;
  if (verify.length) {
    if (!isAdapterAvailable(ctx, userId, GDRIVE)) {
      return { status: 409, error: 'adapter_unavailable' };
    }
    const verified = await verifyDriveGrants(
      ctx,
      userId,
      verify.map(({ selector }) => selector),
    );
    if (!verified.ok) {
      return {
        status:
          verified.error === 'resource_unverified'
            ? 400
            : verified.error === 'upstream_unavailable'
              ? 502
              : 409,
        error: verified.error,
      };
    }
    pin = verified.pin;
    inserts.push(...verify);
  }
  return { parsed, inserts, retained, session, ...(pin && { pin }) };
}

/**
 * Re-checks a prepared save inside the write transaction, before its first mutation: the
 * verifying account is still connected, and the edited session and all of its rules are exactly
 * as prepared. A session revoked, edited or granted more while Drive rules were being verified
 * is never overwritten or reactivated by the stale save.
 */
export function checkPreparedSave(
  tx: Pick<Database, 'select'>,
  userId: string,
  sessionId: string | undefined,
  prepared: PreparedSave,
): SaveFailure | null {
  if (prepared.pin) {
    try {
      prepared.pin.assert();
    } catch {
      return { status: 409, error: 'adapter_unavailable' };
    }
  }
  const { stored: _stored, ...current } = sessionSnapshot(tx, userId, sessionId);
  return JSON.stringify(current) === JSON.stringify(prepared.session)
    ? null
    : { status: 409, error: 'scope_changed' };
}

/**
 * Replaces a session's rules. A unified save replaces the whole session and expires all of its
 * pending approvals; a legacy save replaces and expires only its adapter's (D6). Retained rows
 * stay untouched; every other row in scope is removed.
 */
export function replaceSessionRules(
  tx: Pick<Database, 'update' | 'delete' | 'insert'>,
  {
    userId,
    sessionId,
    prepared,
    now,
    addedVia,
  }: {
    userId: string;
    sessionId: string;
    prepared: Pick<PreparedSave, 'parsed' | 'inserts' | 'retained'>;
    now: number;
    addedVia: 'initial_bind' | 'ui_edit';
  },
) {
  const { parsed, inserts, retained } = prepared;
  const adapterScope = parsed.mode === 'legacy' ? parsed.adapterId : undefined;
  tx.update(approvalRequests)
    .set({ status: 'EXPIRED', decidedAt: now })
    .where(
      and(
        eq(approvalRequests.sessionId, sessionId),
        eq(approvalRequests.userId, userId),
        eq(approvalRequests.status, 'PENDING'),
        adapterScope === undefined ? undefined : eq(approvalRequests.adapterId, adapterScope),
      ),
    )
    .run();
  tx.delete(sessionScopeRules)
    .where(
      and(
        eq(sessionScopeRules.sessionId, sessionId),
        eq(sessionScopeRules.userId, userId),
        adapterScope === undefined ? undefined : eq(sessionScopeRules.adapterId, adapterScope),
        retained.length
          ? notInArray(
              sessionScopeRules.id,
              retained.map(({ id }) => id),
            )
          : undefined,
      ),
    )
    .run();
  if (!inserts.length) return;
  tx.insert(sessionScopeRules)
    .values(
      inserts.map((rule): typeof sessionScopeRules.$inferInsert => ({
        ...rule,
        id: randomUUID(),
        userId,
        sessionId,
        selectorType: 'hierarchy',
        actions: ['read'],
        addedVia,
        createdAt: now,
      })),
    )
    .run();
}

export function saveFailure(c: Context, failure: SaveFailure) {
  return c.json({ error: failure.error }, failure.status);
}

async function queryAdapterScope(
  c: Context,
  ctx: GatewayContext,
  userId: string,
  adapterId: unknown,
  value: unknown,
  mode: 'browse' | 'search',
) {
  const adapter = typeof adapterId === 'string' ? ctx.adapters.get(adapterId) : undefined;
  if (!adapter || (mode === 'search' && !adapter.searchScope)) {
    return c.json({ error: 'invalid_request' }, 400);
  }
  // An unconfigured adapter is never contacted (D11).
  if (!adapterConfigured(ctx, adapter.manifest.id)) {
    return c.json({ error: 'adapter_unavailable' }, 409);
  }
  try {
    const upstream =
      adapter.manifest.id === GDRIVE
        ? pinnedDriveInvoker(ctx, userId).invoker
        : ctx.upstream.transport.scopedInvoker({
            adapter,
            userId,
            allowedActions: ['read'],
          });
    if (mode === 'search' && adapter.searchScope) {
      return c.json(await adapter.searchScope(upstream, { query: value }));
    }
    return c.json(await adapter.browseScope(upstream, { url: value }));
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_SCOPE_INPUT') {
      return c.json({ error: 'invalid_request' }, 400);
    }
    return c.json({ error: 'not_found' }, 404);
  }
}

export function browseAdapterScope(
  c: Context,
  ctx: GatewayContext,
  userId: string,
  adapterId: unknown,
  url: unknown,
) {
  return queryAdapterScope(c, ctx, userId, adapterId, url, 'browse');
}

export function searchAdapterScope(
  c: Context,
  ctx: GatewayContext,
  userId: string,
  adapterId: unknown,
  query: unknown,
) {
  return queryAdapterScope(c, ctx, userId, adapterId, query, 'search');
}

export function registerBindRoutes(app: Hono, ctx: GatewayContext) {
  const api = new Hono();
  const requireSession = requireHumanSession(ctx, { csrf: false });
  const requireCsrf = requireHumanSession(ctx, { csrf: true });
  const sessions = new SessionResolver(ctx.db);
  const lookup = (userId: string, row: { bindingKind: string; externalKey: string }) =>
    sessions.lookup(userId, row as SessionBinding);

  api.get('/api/bind', requireSession, (c) => {
    const { userId } = c.get('humanSession');
    const ticket = checkTicket(ctx.db, c.req.query('ticket'), userId, ctx.now());
    if (!('row' in ticket) || !ticket.row) return c.json({ error: ticket.error }, ticket.status);
    // Preload only this exact (user, host kind, conversation) binding, including dormant grants,
    // so adding one service keeps the others (D3, D11).
    const session = lookup(userId, ticket.row);
    return c.json({
      expiresAt: ticket.row.expiresAt,
      adapters: adapterStatuses(ctx, userId),
      existingRules: (session?.rules ?? []).map(({ adapterId, selector, displayLabel }) => ({
        adapterId,
        selector,
        displayLabel,
      })),
    });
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

  api.post('/api/bind/search', rejectBearer, requireCsrf, async (c) => {
    const { body, response } = await readJson(c);
    if (response) return response;
    const { userId } = c.get('humanSession');
    const ticket = checkTicket(ctx.db, body.ticket, userId, ctx.now());
    if (!('row' in ticket) || !ticket.row) return c.json({ error: ticket.error }, ticket.status);
    return searchAdapterScope(c, ctx, userId, body.adapterId, body.query);
  });

  api.post('/api/bind', rejectBearer, requireCsrf, async (c) => {
    const { body, response } = await readJson(c);
    if (response) return response;
    const parsed = parseSessionRules(ctx, body);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);

    const { userId } = c.get('humanSession');
    // Authenticate the ticket before any upstream verification.
    const preflight = checkTicket(ctx.db, body.ticket, userId, ctx.now());
    if (!('row' in preflight) || !preflight.row) {
      return c.json({ error: preflight.error }, preflight.status);
    }
    const existingId = lookup(userId, preflight.row)?.id;
    const prepared = await prepareRuleSave(ctx, userId, parsed, existingId);
    if ('error' in prepared) return saveFailure(c, prepared);

    const result = ctx.db.transaction(
      (
        tx,
      ):
        | SaveFailure
        | { ruleCount: number; sessionId: string; allowed: ReturnType<typeof allowedSummary> } => {
        const now = ctx.now();
        const ticket = checkTicket(tx, body.ticket, userId, now);
        if (!('row' in ticket) || !ticket.row) return ticket;
        const { ticketHash, bindingKind, externalKey } = ticket.row;
        const current = tx
          .select({ id: workSessions.id })
          .from(workSessions)
          .where(
            and(
              eq(workSessions.userId, userId),
              eq(workSessions.bindingKind, bindingKind),
              eq(workSessions.externalKey, externalKey),
            ),
          )
          .get();
        if (current?.id !== existingId) return { status: 409, error: 'scope_changed' } as const;
        const stale = checkPreparedSave(tx, userId, existingId, prepared);
        if (stale) return stale;
        if (!consumeBindTicket(tx, { ticketHash, userId, now }))
          return { status: 410, error: 'ticket_used' } as const;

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

        replaceSessionRules(tx, { userId, sessionId, prepared, now, addedVia: 'initial_bind' });
        return {
          ruleCount: parsed.rules.length,
          sessionId,
          allowed: allowedSummary(ctx, userId, sessionId),
        };
      },
      { behavior: 'immediate' },
    );
    if (!('ruleCount' in result)) return c.json({ error: result.error }, result.status);
    ctx.sessionCaps.clear(result.sessionId);
    return c.json({ ok: true, ruleCount: result.ruleCount, allowed: result.allowed });
  });

  app.route('/', api);
}
