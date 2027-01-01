import type { ScopeRule } from '@scopemcp/adapter-sdk';
import { and, eq } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { sessionScopeRules, workSessions } from './db/schema.js';
import { isPlainObject } from './selector.js';

export const ANTHROPIC_SESSION_META_KEY = 'com.anthropic/session';
export const OPENAI_SESSION_META_KEY = 'openai/session';
export const PROFILE_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export type WorkSessionBindingKind = (typeof workSessions.$inferSelect)['bindingKind'];

export function isProfileSlug(value: unknown): value is string {
  return typeof value === 'string' && PROFILE_SLUG.test(value);
}

export function signedClientKey(sessionId: string, clientId: string): string {
  return `${sessionId}:${clientId}`;
}

export function hasHostSessionMeta(params: unknown): boolean {
  if (!isPlainObject(params) || !Object.hasOwn(params, '_meta')) return false;
  const meta = params._meta;
  return (
    isPlainObject(meta) &&
    (Object.hasOwn(meta, ANTHROPIC_SESSION_META_KEY) ||
      Object.hasOwn(meta, OPENAI_SESSION_META_KEY))
  );
}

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

  lookup(userId: string, binding: { bindingKind: WorkSessionBindingKind; externalKey: string }) {
    const session = this.db
      .select()
      .from(workSessions)
      .where(
        and(
          eq(workSessions.userId, userId),
          eq(workSessions.bindingKind, binding.bindingKind),
          eq(workSessions.externalKey, binding.externalKey),
        ),
      )
      .get();
    return session ? this.withRules(session) : null;
  }

  lookupById(userId: string, id: string) {
    const session = this.db
      .select()
      .from(workSessions)
      .where(and(eq(workSessions.userId, userId), eq(workSessions.id, id)))
      .get();
    return session ? this.withRules(session) : null;
  }

  claimSignedClient(userId: string, sessionId: string, clientId: string, now: number): boolean {
    const result = this.db
      .update(workSessions)
      .set({ externalKey: signedClientKey(sessionId, clientId), updatedAt: now })
      .where(
        and(
          eq(workSessions.id, sessionId),
          eq(workSessions.userId, userId),
          eq(workSessions.bindingKind, 'signed_token'),
          eq(workSessions.externalKey, sessionId),
          eq(workSessions.status, 'active'),
        ),
      )
      .returning({ id: workSessions.id })
      .all();
    return result.length === 1;
  }

  private withRules({
    id,
    userId,
    status,
    label,
    bindingKind,
    externalKey,
  }: typeof workSessions.$inferSelect) {
    const rules: ScopeRule[] =
      status === 'active'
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
            .where(and(eq(sessionScopeRules.sessionId, id), eq(sessionScopeRules.userId, userId)))
            .all()
        : [];
    return { id, status, label, bindingKind, externalKey, rules };
  }
}
