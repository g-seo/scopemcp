import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type NodeDatabase, openDatabase } from '../src/db/node.js';

const now = 1_700_000_000_000;

function seedSession(db: NodeDatabase, id: string, externalKey: string) {
  db.insert(schema.workSessions)
    .values({
      id,
      userId: 'u1',
      label: id,
      bindingKind: 'anthropic_session',
      externalKey,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  db.insert(schema.sessionScopeRules)
    .values({
      id: `rule-${id}`,
      userId: 'u1',
      sessionId: id,
      adapterId: 'notion',
      selectorType: 'hierarchy',
      selector: { resourceId: `page-${id}`, includeDescendants: true },
      actions: ['read'],
      displayLabel: id,
      addedVia: 'initial_bind',
      createdAt: now,
    })
    .run();
}

describe('openDatabase', () => {
  let dir: string;
  let db: NodeDatabase;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'scopemcp-'));
    db = openDatabase(join(dir, 'nested', 'test.db'));
    db.insert(schema.users)
      .values({ id: 'u1', email: 'alice@example.com', passwordHash: 'x', createdAt: now })
      .run();
  });

  afterEach(() => {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses WAL and enforces foreign keys', () => {
    expect(db.$client.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(() =>
      db
        .insert(schema.webUiSessions)
        .values({ sessionHash: 's', userId: 'missing', csrfSecret: 'c', expiresAt: now })
        .run(),
    ).toThrow();
  });

  it('keeps data when an existing database is reopened', () => {
    db.$client.close();
    db = openDatabase(join(dir, 'nested', 'test.db'));
    expect(db.select().from(schema.users).all()).toHaveLength(1);
  });

  it('allows only one work session per conversation', () => {
    seedSession(db, 'a', 'conversation-1');
    expect(() => seedSession(db, 'b', 'conversation-1')).toThrow();
  });

  it('deletes the rules of a removed session and leaves other sessions unchanged', () => {
    seedSession(db, 'a', 'conversation-1');
    seedSession(db, 'b', 'conversation-2');

    db.delete(schema.workSessions).where(eq(schema.workSessions.id, 'a')).run();

    const rules = db.select().from(schema.sessionScopeRules).all();
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      sessionId: 'b',
      selector: { resourceId: 'page-b', includeDescendants: true },
      actions: ['read'],
    });
  });
});
