import {
  collectCrossServiceGrants,
  foreignServices,
  hasHostSessionMeta,
  isPlainObject,
  maskCrossServiceText,
  resolveSessionBinding,
  SessionResolver,
  type StatusTicketBinding,
  schema,
  type splitSessionTokenArg,
} from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import type { GatewayContext } from './app.js';
import { adapterStatuses } from './control-plane.js';

type Session = NonNullable<ReturnType<SessionResolver['lookupById']>>;
type RuleMatch = { adapterId: string; resourceId: unknown };

export function statusBindingForSession(session: Session): StatusTicketBinding {
  return {
    kind: session.bindingKind,
    key: session.bindingKind === 'signed_token' ? session.id : (session.externalKey ?? ''),
  };
}

export function allowedSummary(
  ctx: GatewayContext,
  userId: string,
  sessionId: string,
  match?: RuleMatch,
) {
  return ctx.db.transaction(() => {
    const active = new Set(
      adapterStatuses(ctx, userId)
        .filter(({ status }) => status === 'active')
        .map(({ id }) => id),
    );
    const session = new SessionResolver(ctx.db).lookupById(userId, sessionId);
    const rules = session?.rules.filter(({ adapterId }) => active.has(adapterId)) ?? [];
    const grants = collectCrossServiceGrants(rules, sessionId);
    const services = foreignServices('scope_status');
    const items = rules
      .filter(
        ({ adapterId, selector }) =>
          !match || (adapterId === match.adapterId && selector.resourceId === match.resourceId),
      )
      .map(({ adapterId, displayLabel }) => ({
        adapterId,
        label: maskCrossServiceText(displayLabel, services, grants),
      }));
    return { count: items.length, items };
  });
}

export function summaryText(ctx: GatewayContext, allowed: ReturnType<typeof allowedSummary>) {
  const labels = allowed.items.map(
    ({ adapterId, label }) =>
      `${JSON.stringify(label)} (${ctx.adapters.get(adapterId)?.manifest.displayName ?? adapterId})`,
  );
  const count = `${allowed.count} ${allowed.count === 1 ? 'item' : 'items'}`;
  return labels.length ? `${count}: ${labels.join(', ')}` : count;
}

type Outcome =
  | { status: 'expired' | 'denied' }
  | { status: 'pending'; expiresAt: number }
  | { status: 'approved'; allowed: ReturnType<typeof allowedSummary> };

export function bindOutcome(
  ctx: GatewayContext,
  userId: string,
  ticketHash: string,
  binding: StatusTicketBinding,
): Outcome {
  const { bindTickets } = schema;
  const row = ctx.db.select().from(bindTickets).where(eq(bindTickets.ticketHash, ticketHash)).get();
  if (
    !row ||
    row.userId !== userId ||
    row.bindingKind !== binding.kind ||
    row.externalKey !== binding.key
  ) {
    return { status: 'expired' };
  }
  if (row.usedAt === null) {
    return row.expiresAt > ctx.now()
      ? { status: 'pending', expiresAt: row.expiresAt }
      : { status: 'expired' };
  }
  const session = new SessionResolver(ctx.db).lookup(userId, row);
  return session?.status === 'active'
    ? { status: 'approved', allowed: allowedSummary(ctx, userId, session.id) }
    : { status: 'expired' };
}

function sameBinding(left: StatusTicketBinding, right: StatusTicketBinding) {
  return left.kind === right.kind && left.key === right.key;
}

export function approvalOutcome(
  ctx: GatewayContext,
  userId: string,
  requestId: string,
  expected: { sessionId: string } | { binding: StatusTicketBinding },
): Outcome {
  const { approvalRequests } = schema;
  const row = ctx.db
    .select()
    .from(approvalRequests)
    .where(eq(approvalRequests.id, requestId))
    .get();
  if (!row || row.userId !== userId || row.kind !== 'scope_expansion') return { status: 'expired' };
  const session = new SessionResolver(ctx.db).lookupById(userId, row.sessionId);
  if (
    session?.status !== 'active' ||
    ('sessionId' in expected
      ? session.id !== expected.sessionId
      : !sameBinding(expected.binding, statusBindingForSession(session)))
  )
    return { status: 'expired' };

  if (row.status === 'PENDING' && row.expiresAt > ctx.now()) {
    return { status: 'pending', expiresAt: row.expiresAt };
  }
  if (row.status === 'DENIED') return { status: 'denied' };
  if (row.status !== 'APPROVED') return { status: 'expired' };
  return {
    status: 'approved',
    allowed: allowedSummary(ctx, userId, row.sessionId, {
      adapterId: row.adapterId,
      resourceId: isPlainObject(row.payload.selector) ? row.payload.selector.resourceId : undefined,
    }),
  };
}

export function statusOutcome(
  ctx: GatewayContext,
  userId: string,
  profileSlug: string | null,
  params: unknown,
  tokenArg: ReturnType<typeof splitSessionTokenArg>,
): Outcome {
  const expired = { status: 'expired' } as const;
  const { args } = tokenArg;
  if (!isPlainObject(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'ticket')) {
    return expired;
  }
  const ticket = ctx.upstream.statusTickets.open(userId, args.ticket, ctx.now());
  if (!ticket) return expired;
  const { binding, ref } = ticket;
  const hostPresent = hasHostSessionMeta(params);
  if (profileSlug !== null && !sameBinding(binding, { kind: 'profile_url', key: profileSlug }))
    return expired;
  if (tokenArg.present) {
    const sessionId = ctx.upstream.sessionTokens.verify(userId, tokenArg.token);
    if (!sessionId || !sameBinding(binding, { kind: 'signed_token', key: sessionId }))
      return expired;
  }
  if (hostPresent) {
    const host = resolveSessionBinding(params);
    if (
      !host ||
      'error' in host ||
      !sameBinding(binding, { kind: host.bindingKind, key: host.externalKey })
    ) {
      return expired;
    }
  }
  if (
    profileSlug === null &&
    !tokenArg.present &&
    !hostPresent &&
    binding.kind !== 'anthropic_session'
  ) {
    return expired;
  }
  return ctx.db.transaction(() =>
    ref.kind === 'bind'
      ? bindOutcome(ctx, userId, ref.ticketHash, binding)
      : approvalOutcome(ctx, userId, ref.requestId, { binding }),
  );
}
