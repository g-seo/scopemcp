import { schema, writeAuditLog } from '@scopemcp/core';
import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { GatewayContext } from './app.js';
import { isAdapterAvailable, rejectBearer, requireHumanSession } from './control-plane.js';
import { driveProvenance, GDRIVE } from './drive.js';

import { profileResource } from './oauth.js';

const { approvalRequests, auditLogs, sessionScopeRules, workSessions } = schema;

export function registerSessionRoutes(app: Hono, ctx: GatewayContext) {
  const api = new Hono();
  const requireSession = requireHumanSession(ctx, { csrf: false });
  const requireCsrf = requireHumanSession(ctx, { csrf: true });

  api.get('/api/sessions', rejectBearer, requireSession, (c) => {
    const { userId } = c.get('humanSession');
    const sessions = ctx.db
      .select({
        id: workSessions.id,
        label: workSessions.label,
        bindingKind: workSessions.bindingKind,
        status: workSessions.status,
        externalKey: workSessions.externalKey,
        createdAt: workSessions.createdAt,
        updatedAt: workSessions.updatedAt,
      })
      .from(workSessions)
      .where(eq(workSessions.userId, userId))
      .orderBy(desc(workSessions.updatedAt))
      .all();
    const rules = ctx.db
      .select()
      .from(sessionScopeRules)
      .where(eq(sessionScopeRules.userId, userId))
      .all();
    const grouped = new Map<
      string,
      Omit<typeof sessionScopeRules.$inferSelect, 'sessionId' | 'userId'>[]
    >();
    for (const { sessionId, userId: _owner, ...rule } of rules) {
      const list = grouped.get(sessionId);
      if (list) list.push(rule);
      else grouped.set(sessionId, [rule]);
    }
    return c.json({
      sessions: sessions.map(({ externalKey, ...session }) => ({
        ...session,
        ...(session.bindingKind === 'profile_url' && externalKey !== null
          ? { profileUrl: profileResource(ctx, externalKey) }
          : {}),
        ...(session.bindingKind === 'signed_token'
          ? { clientBound: externalKey !== session.id }
          : {}),
        rules: grouped.get(session.id) ?? [],
      })),
    });
  });

  api.post('/api/sessions/:id/rules/:ruleId/revoke', rejectBearer, requireCsrf, async (c) => {
    const { userId } = c.get('humanSession');
    const sessionId = c.req.param('id');
    const ruleId = c.req.param('ruleId');
    const owned = and(
      eq(sessionScopeRules.id, ruleId),
      eq(sessionScopeRules.sessionId, sessionId),
      eq(sessionScopeRules.userId, userId),
    );
    const original = ctx.db.select().from(sessionScopeRules).where(owned).get();
    if (!original) return c.json({ error: 'not_found' }, 404);
    const resourceId =
      typeof original.selector.resourceId === 'string' ? original.selector.resourceId : null;
    // Live provenance is looked up only for a configured, active Drive (D11, D12). Otherwise the
    // rule is deleted locally with zero upstream calls and its target is hashed.
    const pin =
      original.adapterId === GDRIVE &&
      resourceId !== null &&
      isAdapterAvailable(ctx, userId, GDRIVE)
        ? await driveProvenance(ctx, userId, resourceId)
        : null;
    const revoked = ctx.db.transaction(
      (tx) => {
        const rule = tx.delete(sessionScopeRules).where(owned).returning().get();
        if (!rule) return false;
        const target =
          typeof rule.selector.resourceId === 'string' ? rule.selector.resourceId : null;
        let verified = pin !== null && target === resourceId;
        if (verified) {
          try {
            pin?.assert();
          } catch {
            verified = false;
          }
        }
        writeAuditLog(tx, {
          ts: ctx.now(),
          userId,
          sessionId,
          adapterId: rule.adapterId,
          tool: 'scope_revoke',
          action: 'admin',
          targetId: target,
          targetIdVerified: verified,
          decision: 'REVOKED',
          reasonCode: 'RULE_REVOKED',
          latencyMs: null,
        });
        return true;
      },
      { behavior: 'immediate' },
    );
    if (!revoked) return c.json({ error: 'not_found' }, 404);
    ctx.sessionCaps.clear(sessionId);
    return c.json({ ok: true });
  });

  api.post('/api/sessions/:id/revoke', rejectBearer, requireCsrf, (c) => {
    const { userId } = c.get('humanSession');
    const sessionId = c.req.param('id');
    const revoked = ctx.db.transaction(
      (tx) => {
        const now = ctx.now();
        const owner = and(eq(workSessions.id, sessionId), eq(workSessions.userId, userId));
        const session = tx
          .select({ bindingKind: workSessions.bindingKind })
          .from(workSessions)
          .where(owner)
          .get();
        if (!session) return false;
        tx.update(workSessions)
          .set({
            status: 'revoked',
            updatedAt: now,
            ...(session.bindingKind === 'signed_token' ? { externalKey: sessionId } : {}),
          })
          .where(owner)
          .run();
        tx.delete(sessionScopeRules)
          .where(
            and(eq(sessionScopeRules.sessionId, sessionId), eq(sessionScopeRules.userId, userId)),
          )
          .run();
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
        writeAuditLog(tx, {
          ts: now,
          userId,
          sessionId,
          adapterId: 'gateway',
          tool: 'scope_revoke',
          action: 'admin',
          decision: 'REVOKED',
          reasonCode: 'SESSION_REVOKED',
          latencyMs: null,
        });
        return true;
      },
      { behavior: 'immediate' },
    );
    if (!revoked) return c.json({ error: 'not_found' }, 404);
    ctx.sessionCaps.clear(sessionId);
    return c.json({ ok: true });
  });

  api.get('/api/audit', rejectBearer, requireSession, (c) => {
    const { userId } = c.get('humanSession');
    const { sessionId, adapterId, decision, limit: rawLimit } = c.req.query();
    const auditDecision = auditLogs.decision.enumValues.find((value) => value === decision);
    const limit = Number(rawLimit ?? 100);
    if (
      (decision !== undefined && !auditDecision) ||
      (sessionId !== undefined && sessionId.length > 128) ||
      (adapterId !== undefined && adapterId.length > 128) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 500
    ) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const entries = ctx.db
      .select({
        id: auditLogs.id,
        ts: auditLogs.ts,
        sessionId: auditLogs.sessionId,
        adapterId: auditLogs.adapterId,
        tool: auditLogs.tool,
        action: auditLogs.action,
        targetId: auditLogs.targetId,
        decision: auditLogs.decision,
        reasonCode: auditLogs.reasonCode,
        latencyMs: auditLogs.latencyMs,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.userId, userId),
          sessionId === undefined ? undefined : eq(auditLogs.sessionId, sessionId),
          adapterId === undefined ? undefined : eq(auditLogs.adapterId, adapterId),
          auditDecision === undefined ? undefined : eq(auditLogs.decision, auditDecision),
        ),
      )
      .orderBy(desc(auditLogs.ts), desc(auditLogs.id))
      .limit(limit)
      .all();
    return c.json({ entries });
  });

  app.route('/', api);
}
