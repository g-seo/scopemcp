import { type Database, schema } from '@scopemcp/core';
import { and, eq, sql } from 'drizzle-orm';
import { sha256Hex } from './security.js';

export interface SessionCapsStore {
  forSession(sessionId: string): {
    has(ref: string): Promise<boolean>;
    grant(ref: string): Promise<void>;
  };
  has(sessionId: string, ref: string): boolean;
  clear(sessionId: string): void;
}

const { sessionCapGenerations: generations, sessionCapabilities: capabilities } = schema;

export function createSessionCaps(db: Database): SessionCapsStore {
  const generationOf = (store: Pick<Database, 'select'>, sessionId: string) =>
    store
      .select({ generation: generations.generation })
      .from(generations)
      .where(eq(generations.sessionId, sessionId))
      .get()?.generation ?? 0;

  const has = (sessionId: string, generation: number, ref: string) =>
    db
      .select({ refHash: capabilities.refHash })
      .from(capabilities)
      .where(
        and(
          eq(capabilities.sessionId, sessionId),
          eq(capabilities.generation, generation),
          eq(capabilities.refHash, sha256Hex(ref)),
        ),
      )
      .get() !== undefined;

  return {
    forSession(sessionId) {
      const generation = generationOf(db, sessionId);
      return {
        async has(ref) {
          return has(sessionId, generation, ref);
        },
        async grant(ref) {
          db.transaction(
            (tx) => {
              // Calls that started before clear cannot restore revoked grants.
              if (generationOf(tx, sessionId) !== generation) return;
              tx.insert(capabilities)
                .values({ sessionId, generation, refHash: sha256Hex(ref) })
                .onConflictDoNothing()
                .run();
            },
            { behavior: 'immediate' },
          );
        },
      };
    },
    has(sessionId, ref) {
      return has(sessionId, generationOf(db, sessionId), ref);
    },
    clear(sessionId) {
      db.transaction(
        (tx) => {
          tx.insert(generations)
            .values({ sessionId, generation: 1 })
            .onConflictDoUpdate({
              target: generations.sessionId,
              set: { generation: sql`${generations.generation} + 1` },
            })
            .run();
          tx.delete(capabilities).where(eq(capabilities.sessionId, sessionId)).run();
        },
        { behavior: 'immediate' },
      );
    },
  };
}
