import { randomUUID } from 'node:crypto';
import { type Database, isPlainObject, schema, writeAuditLog } from '@scopemcp/core';
import { and, desc, eq, gt, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import type { GatewayContext } from './app.js';
import { parseRules } from './bind.js';
import { readJson, rejectBearer, requireHumanSession } from './control-plane.js';
import { randomToken, safeEqual } from './security.js';

const { approvalRequests, sessionScopeRules, workSessions } = schema;
export const APPROVAL_TTL_MS = 15 * 60 * 1000;
const EXPANSION_TOOL = 'scope_request_expansion';

function sameResourceRules(
  tx: Pick<Database, 'select'>,
  {
    userId,
    sessionId,
    adapterId,
    resourceId,
  }: { userId: string; sessionId: string; adapterId: string; resourceId: unknown },
) {
  return tx
    .select({ id: sessionScopeRules.id, selector: sessionScopeRules.selector })
    .from(sessionScopeRules)
    .where(
      and(
        eq(sessionScopeRules.userId, userId),
        eq(sessionScopeRules.sessionId, sessionId),
        eq(sessionScopeRules.adapterId, adapterId),
      ),
    )
    .all()
    .filter(({ selector }) => selector.resourceId === resourceId);
}

function covers(existing: Record<string, unknown>, requested: Record<string, unknown>) {
  return existing.includeDescendants === true || requested.includeDescendants !== true;
}

export function createExpansionRequest(
  ctx: GatewayContext,
  { userId, sessionId, args }: { userId: string; sessionId: string; args: unknown },
) {
  if (
    !isPlainObject(args) ||
    Object.keys(args).some((key) => !['adapterId', 'selector', 'reason'].includes(key)) ||
    typeof args.adapterId !== 'string' ||
    typeof args.reason !== 'string'
  ) {
    return { error: 'INVALID_REQUEST' } as const;
  }
  const { adapterId } = args;
  const adapter = ctx.adapters.get(adapterId);
  const reason = args.reason.trim();
  if (!adapter || !reason || reason.length > 500) return { error: 'INVALID_REQUEST' } as const;
  const rule = parseRules([{ selector: args.selector }], adapter.manifest.selectorSchema)?.[0];
  if (!rule) return { error: 'INVALID_REQUEST' } as const;

  const id = randomUUID();
  return ctx.db.transaction(
    (tx) => {
      const session = tx
        .select({ status: workSessions.status })
        .from(workSessions)
        .where(and(eq(workSessions.id, sessionId), eq(workSessions.userId, userId)))
        .get();
      if (session?.status !== 'active') return { error: 'SCOPE_NOT_CONFIGURED' } as const;
      const same = sameResourceRules(tx, {
        userId,
        sessionId,
        adapterId,
        resourceId: rule.selector.resourceId,
      });
      if (same.some(({ selector }) => covers(selector, rule.selector))) {
        return { error: 'ALREADY_ALLOWED' } as const;
      }
      const now = ctx.now();
      tx.insert(approvalRequests)
        .values({
          id,
          userId,
          sessionId,
          adapterId,
          kind: 'scope_expansion',
          payload: rule,
          reason,
          csrfNonce: randomToken(),
          status: 'PENDING',
          createdAt: now,
          expiresAt: now + ctx.approvalTtlMs,
        })
        .run();
      writeAuditLog(tx, {
        ts: now,
        userId,
        sessionId,
        adapterId,
        tool: EXPANSION_TOOL,
        action: 'admin',
        targetId: rule.selector.resourceId as string,
        decision: 'PENDING',
        reasonCode: 'EXPANSION_REQUESTED',
        latencyMs: null,
      });
      return { requestId: id, approvalUrl: `${ctx.publicBaseUrl}/ui/approvals/${id}` };
    },
    { behavior: 'immediate' },
  );
}

export function registerApprovalRoutes(app: Hono, ctx: GatewayContext) {
  const api = new Hono();
  const requireSession = requireHumanSession(ctx, { csrf: false });
  const requireCsrf = requireHumanSession(ctx, { csrf: true });
  const sessionJoin = and(
    eq(approvalRequests.sessionId, workSessions.id),
    eq(approvalRequests.userId, workSessions.userId),
  );
  api.get('/api/approvals', rejectBearer, requireSession, (c) => {
    const rows = ctx.db
      .select({
        id: approvalRequests.id,
        adapterId: approvalRequests.adapterId,
        payload: approvalRequests.payload,
        reason: approvalRequests.reason,
        session: { id: workSessions.id, label: workSessions.label },
        createdAt: approvalRequests.createdAt,
        expiresAt: approvalRequests.expiresAt,
      })
      .from(approvalRequests)
      .innerJoin(workSessions, sessionJoin)
      .where(
        and(
          eq(approvalRequests.userId, c.get('humanSession').userId),
          eq(approvalRequests.kind, 'scope_expansion'),
          eq(approvalRequests.status, 'PENDING'),
          gt(approvalRequests.expiresAt, ctx.now()),
        ),
      )
      .orderBy(desc(approvalRequests.createdAt))
      .all();
    return c.json({
      approvals: rows.map(({ payload, ...row }) => ({ ...row, selector: payload.selector })),
    });
  });

  api.get('/api/approvals/:id', rejectBearer, requireSession, (c) => {
    const result = ctx.db
      .select({
        approval: approvalRequests,
        session: { id: workSessions.id, label: workSessions.label, status: workSessions.status },
      })
      .from(approvalRequests)
      .innerJoin(workSessions, sessionJoin)
      .where(
        and(
          eq(approvalRequests.id, c.req.param('id')),
          eq(approvalRequests.kind, 'scope_expansion'),
        ),
      )
      .get();
    if (!result) return c.json({ error: 'not_found' }, 404);
    const { approval, session } = result;
    if (approval.userId !== c.get('humanSession').userId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const { id, kind, status, adapterId, payload, reason, createdAt, expiresAt, csrfNonce } =
      approval;
    return c.json({
      id,
      kind,
      status,
      adapterId,
      selector: payload.selector,
      displayLabel: payload.displayLabel,
      reason,
      session,
      createdAt,
      expiresAt,
      ...(status === 'PENDING' && expiresAt > ctx.now() ? { csrfNonce } : {}),
    });
  });

  for (const action of ['approve', 'deny'] as const) {
    api.post(`/api/approvals/:id/${action}`, rejectBearer, requireCsrf, async (c) => {
      const { body, response } = await readJson(c);
      if (response) return response;
      const { userId } = c.get('humanSession');
      const id = c.req.param('id');
      const result = ctx.db.transaction(
        (tx) => {
          const row = tx
            .select()
            .from(approvalRequests)
            .where(and(eq(approvalRequests.id, id), eq(approvalRequests.kind, 'scope_expansion')))
            .get();
          if (!row) return { error: 'not_found', code: 404 } as const;
          if (row.userId !== userId) return { error: 'forbidden', code: 403 } as const;
          if (typeof body.csrfNonce !== 'string' || !safeEqual(body.csrfNonce, row.csrfNonce)) {
            return { error: 'approval_nonce_invalid', code: 403 } as const;
          }
          if (row.status !== 'PENDING') return { error: 'approval_closed', code: 409 } as const;
          const pending = and(eq(approvalRequests.id, id), eq(approvalRequests.status, 'PENDING'));
          const now = ctx.now();
          if (row.expiresAt <= now) {
            tx.update(approvalRequests)
              .set({ status: 'EXPIRED', decidedAt: now })
              .where(pending)
              .run();
            return { error: 'approval_expired', code: 410 } as const;
          }

          const adapter = ctx.adapters.get(row.adapterId);
          const rule = adapter && parseRules([row.payload], adapter.manifest.selectorSchema)?.[0];
          const approved = action === 'approve';
          let matchingRuleIds: string[] = [];
          if (approved) {
            const session = tx
              .select({ status: workSessions.status })
              .from(workSessions)
              .where(and(eq(workSessions.id, row.sessionId), eq(workSessions.userId, userId)))
              .get();
            if (session?.status !== 'active')
              return { error: 'session_inactive', code: 409 } as const;
            if (!rule) return { error: 'invalid_selector', code: 409 } as const;
            const same = sameResourceRules(tx, {
              userId,
              sessionId: row.sessionId,
              adapterId: row.adapterId,
              resourceId: rule.selector.resourceId,
            });
            if (same.some(({ selector }) => covers(selector, rule.selector))) {
              tx.update(approvalRequests)
                .set({ status: 'EXPIRED', decidedAt: now })
                .where(pending)
                .run();
              return { error: 'already_allowed', code: 409 } as const;
            }
            matchingRuleIds = same.map(({ id }) => id);
          }
          const status = approved ? 'APPROVED' : 'DENIED';
          const decided = tx
            .update(approvalRequests)
            .set({ status, decidedAt: now })
            .where(pending)
            .run();
          if (decided.changes !== 1) return { error: 'approval_closed', code: 409 } as const;
          if (approved && rule && matchingRuleIds.length) {
            tx.update(sessionScopeRules)
              .set({ selector: rule.selector })
              .where(inArray(sessionScopeRules.id, matchingRuleIds))
              .run();
          } else if (approved && rule) {
            tx.insert(sessionScopeRules)
              .values({
                id: randomUUID(),
                userId,
                sessionId: row.sessionId,
                adapterId: row.adapterId,
                selectorType: 'hierarchy',
                ...rule,
                actions: ['read'],
                addedVia: 'expansion_approval',
                createdAt: now,
              })
              .run();
          }
          writeAuditLog(tx, {
            ts: now,
            userId,
            sessionId: row.sessionId,
            adapterId: row.adapterId,
            tool: EXPANSION_TOOL,
            action: 'admin',
            targetId: (rule?.selector.resourceId as string | undefined) ?? null,
            decision: approved ? 'APPROVED' : 'DENY',
            reasonCode: approved ? 'HUMAN_APPROVED' : 'HUMAN_DENIED',
            latencyMs: null,
          });
          return { ok: true, status } as const;
        },
        { behavior: 'immediate' },
      );
      if ('error' in result) return c.json({ error: result.error }, result.code);
      return c.json(result);
    });
  }

  app.route('/', api);
}
