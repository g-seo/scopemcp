import type { ScopeRule } from '@scopemcp/adapter-sdk';
import { and, eq } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { sessionScopeRules, workSessions } from './db/schema.js';
import { isPlainObject } from './selector.js';

export const ANTHROPIC_SESSION_META_KEY = 'com.anthropic/session';
export type SessionBinding = { bindingKind: 'anthropic_session'; externalKey: string };

export function resolveSessionBinding(params: unknown): SessionBinding | null {
  if (!isPlainObject(params) || !Object.hasOwn(params, '_meta')) return null;
  const meta = params._meta;
  if (!isPlainObject(meta) || !Object.hasOwn(meta, ANTHROPIC_SESSION_META_KEY)) return null;
  const externalKey = meta[ANTHROPIC_SESSION_META_KEY];
  if (typeof externalKey !== 'string' || externalKey.length > 512 || !externalKey.trim()) {
    return null;
  }
  return { bindingKind: 'anthropic_session', externalKey };
}

export class SessionResolver {
  constructor(private readonly db: Database) {}

  resolve(params: unknown): SessionBinding | null {
    return resolveSessionBinding(params);
  }

  lookup(
    userId: string,
    binding: SessionBinding,
  ): {
    id: string;
    status: string;
    label: string;
    rules: ScopeRule[];
  } | null {
    const session = this.db
      .select({ id: workSessions.id, status: workSessions.status, label: workSessions.label })
      .from(workSessions)
      .where(
        and(
          eq(workSessions.userId, userId),
          eq(workSessions.bindingKind, binding.bindingKind),
          eq(workSessions.externalKey, binding.externalKey),
        ),
      )
      .get();
    if (!session) return null;

    const rules =
      session.status === 'active'
        ? this.db
            .select({
              id: sessionScopeRules.id,
              sessionId: sessionScopeRules.sessionId,
              adapterId: sessionScopeRules.adapterId,
              selectorType: sessionScopeRules.selectorType,
              selector: sessionScopeRules.selector,
              actions: sessionScopeRules.actions,
              displayLabel: sessionScopeRules.displayLabel,
            })
            .from(sessionScopeRules)
            .where(
              and(
                eq(sessionScopeRules.sessionId, session.id),
                eq(sessionScopeRules.userId, userId),
              ),
            )
            .all()
        : [];
    return { ...session, rules };
  }
}
