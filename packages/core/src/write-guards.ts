// The SQLite drivers expose different run() results. Count RETURNING rows on both.
import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { approvalRequests, bindTickets, upstreamOauthStates, workSessions } from './db/schema.js';

type Writer = Pick<Database, 'update' | 'delete' | 'insert'>;

export function claimUpstreamOauthState(
  tx: Writer,
  { userId, adapterId, stateHash }: { userId: string; adapterId: string; stateHash: string },
): boolean {
  const rows = tx
    .delete(upstreamOauthStates)
    .where(
      and(
        eq(upstreamOauthStates.userId, userId),
        eq(upstreamOauthStates.adapterId, adapterId),
        eq(upstreamOauthStates.stateHash, stateHash),
      ),
    )
    .returning({ stateHash: upstreamOauthStates.stateHash })
    .all();
  return rows.length === 1;
}

export function decidePendingApproval(
  tx: Writer,
  { id, status, now }: { id: string; status: 'APPROVED' | 'DENIED'; now: number },
): boolean {
  const rows = tx
    .update(approvalRequests)
    .set({ status, decidedAt: now })
    .where(and(eq(approvalRequests.id, id), eq(approvalRequests.status, 'PENDING')))
    .returning({ id: approvalRequests.id })
    .all();
  return rows.length === 1;
}

export function consumeBindTicket(
  tx: Writer,
  { ticketHash, userId, now }: { ticketHash: string; userId: string; now: number },
): boolean {
  const rows = tx
    .update(bindTickets)
    .set({ usedAt: now })
    .where(
      and(
        eq(bindTickets.ticketHash, ticketHash),
        isNull(bindTickets.usedAt),
        eq(bindTickets.userId, userId),
      ),
    )
    .returning({ ticketHash: bindTickets.ticketHash })
    .all();
  return rows.length === 1;
}

export function insertWorkSessionIfAbsent(
  tx: Writer,
  values: typeof workSessions.$inferInsert,
): boolean {
  const rows = tx
    .insert(workSessions)
    .values(values)
    .onConflictDoNothing({
      target: [workSessions.userId, workSessions.bindingKind, workSessions.externalKey],
    })
    .returning({ id: workSessions.id })
    .all();
  return rows.length > 0;
}

export function resetSignedSessionClient(
  tx: Writer,
  { userId, id, ts }: { userId: string; id: string; ts: number },
): boolean {
  const rows = tx
    .update(workSessions)
    .set({ externalKey: id, updatedAt: ts })
    .where(
      and(
        eq(workSessions.userId, userId),
        eq(workSessions.id, id),
        eq(workSessions.bindingKind, 'signed_token'),
      ),
    )
    .returning({ id: workSessions.id })
    .all();
  return rows.length === 1;
}
