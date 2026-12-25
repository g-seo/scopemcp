import type { ScopeRule } from '@scopemcp/adapter-sdk';
import { and, eq } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { sessionScopeRules, workSessions } from './db/schema.js';
import { isPlainObject } from './selector.js';

export const ANTHROPIC_SESSION_META_KEY = 'com.anthropic/session';
export const OPENAI_SESSION_META_KEY = 'openai/session';
export type SessionBinding = {
  bindingKind: 'anthropic_session' | 'openai_session';
  externalKey: string;
};
export type SessionResolution = SessionBinding | { error: 'AMBIGUOUS_SESSION_META' } | null;

export function resolveSessionBinding(params: unknown): SessionResolution {
  if (!isPlainObject(params) || !Object.hasOwn(params, '_meta')) return null;
  const meta = params._meta;
  if (!isPlainObject(meta)) return null;
  const bindings = [
    [ANTHROPIC_SESSION_META_KEY, 'anthropic_session'],
    [OPENAI_SESSION_META_KEY, 'openai_session'],
  ] as const;
  const present = bindings.filter(([key]) => Object.hasOwn(meta, key));
  if (present.length > 1) return { error: 'AMBIGUOUS_SESSION_META' };
  const entry = present[0];
  if (!entry) return null;
  const [key, bindingKind] = entry;
  const externalKey = meta[key];
  if (typeof externalKey !== 'string' || externalKey.length > 512 || !externalKey.trim()) {
    return null;
  }
  return { bindingKind, externalKey };
}

export class SessionResolver {
  constructor(private readonly db: Database) {}

  resolve(params: unknown): SessionResolution {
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
