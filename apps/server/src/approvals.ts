import { randomUUID } from 'node:crypto';
import {
  type Database,
  decidePendingApproval,
  isPlainObject,
  schema,
  type UpstreamAccountPin,
  writeAuditLog,
} from '@scopemcp/core';
import { and, desc, eq, gt, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import type { GatewayContext } from './app.js';
import { parseRule } from './bind.js';
import {
  isAdapterAvailable,
  readJson,
  rejectBearer,
  requireHumanSession,
} from './control-plane.js';
import { GDRIVE, verifyDriveGrants } from './drive.js';
import { allowedSummary } from './scope-approval.js';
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
  // Only configured and active adapters accept requests, and each request is validated against
  // its own adapter's selector schema, whatever union the advertised schema allows.
  if (!isAdapterAvailable(ctx, userId, adapterId)) return { error: 'INVALID_REQUEST' } as const;
  const parsed = parseRule(adapter, { selector: args.selector });
  if (!parsed) return { error: 'INVALID_REQUEST' } as const;
  const rule = { selector: parsed.selector, displayLabel: parsed.displayLabel };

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
      return {
        expiresAt: now + ctx.approvalTtlMs,
        requestId: id,
      };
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

  type Decision =
    | { error: string; code: 403 | 404 | 409 | 410 | 502 }
    | { ok: true; status: string; allowed?: ReturnType<typeof allowedSummary> };

  /**
   * Checks a decision against the current row. Called once before any live verification and
   * again inside the decision transaction, so a request changed in between is never decided.
   */
  function inspect(
    tx: Pick<Database, 'select' | 'update'>,
    {
      id,
      userId,
      nonce,
      approved,
    }: { id: string; userId: string; nonce: unknown; approved: boolean },
  ) {
    const row = tx
      .select()
      .from(approvalRequests)
      .where(and(eq(approvalRequests.id, id), eq(approvalRequests.kind, 'scope_expansion')))
      .get();
    if (!row) return { error: 'not_found', code: 404 } as const;
    if (row.userId !== userId) return { error: 'forbidden', code: 403 } as const;
    if (typeof nonce !== 'string' || !safeEqual(nonce, row.csrfNonce)) {
      return { error: 'approval_nonce_invalid', code: 403 } as const;
    }
    if (row.status !== 'PENDING') return { error: 'approval_closed', code: 409 } as const;
    const now = ctx.now();
    if (row.expiresAt <= now) return { expired: true, row, now } as const;
    const adapter = ctx.adapters.get(row.adapterId);
    const parsed = adapter ? parseRule(adapter, row.payload) : null;
    const rule = parsed && { selector: parsed.selector, displayLabel: parsed.displayLabel };
    if (approved) {
      const session = tx
        .select({ status: workSessions.status })
        .from(workSessions)
        .where(and(eq(workSessions.id, row.sessionId), eq(workSessions.userId, userId)))
        .get();
      if (session?.status !== 'active') return { error: 'session_inactive', code: 409 } as const;
      if (!rule) return { error: 'invalid_selector', code: 409 } as const;
      if (!isAdapterAvailable(ctx, userId, row.adapterId)) {
        return { error: 'adapter_unavailable', code: 409 } as const;
      }
    }
    return { row, rule, now } as const;
  }

  for (const action of ['approve', 'deny'] as const) {
    api.post(`/api/approvals/:id/${action}`, rejectBearer, requireCsrf, async (c) => {
      const { body, response } = await readJson(c);
      if (response) return response;
      const { userId } = c.get('humanSession');
      const id = c.req.param('id');
      const approved = action === 'approve';
      const input = { id, userId, nonce: body.csrfNonce, approved };

      // A Drive grant is verified live before the decision transaction (D12). Deny stays local.
      let pin: UpstreamAccountPin | undefined;
      const preflight = inspect(ctx.db, input);
      if (approved && 'rule' in preflight && preflight.rule && preflight.row.adapterId === GDRIVE) {
        const verified = await verifyDriveGrants(ctx, userId, [preflight.rule.selector]);
        if (!verified.ok) {
          const code = verified.error === 'upstream_unavailable' ? 502 : 409;
          return c.json({ error: verified.error }, code);
        }
        pin = verified.pin;
      }

      const result = ctx.db.transaction(
        (tx): Decision => {
          const checked = inspect(tx, input);
          if ('error' in checked && checked.error) return checked;
          const { row, now } = checked;
          const pending = and(eq(approvalRequests.id, id), eq(approvalRequests.status, 'PENDING'));
          if ('expired' in checked) {
            tx.update(approvalRequests)
              .set({ status: 'EXPIRED', decidedAt: now })
              .where(pending)
              .run();
            return { error: 'approval_expired', code: 410 };
          }
          const { rule } = checked;
          let matchingRuleIds: string[] = [];
          if (approved && rule) {
            // The verified payload and account must be the ones being approved.
            if (
              row.adapterId === GDRIVE &&
              (!pin ||
                !('rule' in preflight) ||
                JSON.stringify(preflight.rule) !== JSON.stringify(rule))
            ) {
              return { error: 'approval_closed', code: 409 };
            }
            if (pin) {
              try {
                pin.assert();
              } catch {
                return { error: 'adapter_unavailable', code: 409 };
              }
            }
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
              return { error: 'already_allowed', code: 409 };
            }
            matchingRuleIds = same.map(({ id }) => id);
          }
          const status = approved ? 'APPROVED' : 'DENIED';
          if (!decidePendingApproval(tx, { id, status, now }))
            return { error: 'approval_closed', code: 409 };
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
          return {
            ok: true,
            status,
            ...(approved &&
              rule && {
                allowed: allowedSummary(ctx, userId, row.sessionId, {
                  adapterId: row.adapterId,
                  resourceId: rule.selector.resourceId,
                }),
              }),
          };
        },
        { behavior: 'immediate' },
      );
      if ('error' in result) return c.json({ error: result.error }, result.code);
      return c.json(result);
    });
  }

  app.route('/', api);
}
