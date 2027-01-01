import { type Database, schema } from '@scopemcp/core';
import { and, desc, eq, notInArray } from 'drizzle-orm';

const { transportSessions: sessions } = schema;

export function createTransportSessionStore(db: Database, limitPerUser: number) {
  return {
    get(userId: string, clientId: string, transportHash: string): string | undefined {
      return db
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(
          and(
            eq(sessions.userId, userId),
            eq(sessions.clientId, clientId),
            eq(sessions.transportHash, transportHash),
          ),
        )
        .get()?.sessionId;
    },
    record(userId: string, clientId: string, transportHash: string, sessionId: string): void {
      db.transaction(
        (tx) => {
          tx.insert(sessions)
            .values({ userId, clientId, transportHash, sessionId })
            .onConflictDoNothing()
            .run();
          const owned = eq(sessions.userId, userId);
          const newest = tx
            .select({ seq: sessions.seq })
            .from(sessions)
            .where(owned)
            .orderBy(desc(sessions.seq))
            .limit(limitPerUser);
          tx.delete(sessions)
            .where(and(owned, notInArray(sessions.seq, newest)))
            .run();
        },
        { behavior: 'immediate' },
      );
    },
  };
}
