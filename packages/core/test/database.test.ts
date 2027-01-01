import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type NodeDatabase, openDatabase } from '../src/db/node.js';

import { createLegacyDatabase, readOwnedRows } from './support/legacy-database.js';
import { LEGACY_CREATED_AT, LEGACY_USER_ID } from './support/legacy-owner-fixture.js';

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
      .values({ id: 'u1', notionUserIdHash: 'test-owner', createdAt: now })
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

it('upgrades a database at 0002 and preserves every owned row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scopemcp-legacy-'));
  try {
    const path = join(dir, 'legacy.db');
    const before = createLegacyDatabase(path);
    const db = openDatabase(path);
    try {
      expect(db.$client.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.$client.pragma('foreign_key_check')).toEqual([]);
      expect(readOwnedRows(db.$client)).toEqual(before);
      expect(db.select().from(schema.users).get()).toEqual({
        id: LEGACY_USER_ID,
        email: 'legacy@example.com',
        passwordHash: 'legacy-password-hash',
        notionUserIdHash: null,
        createdAt: LEGACY_CREATED_AT,
      });
      const linked = { notionUserIdHash: 'unique-hash', createdAt: now };
      db.insert(schema.users)
        .values({ id: 'linked', ...linked })
        .run();
      expect(
        db.select().from(schema.users).where(eq(schema.users.id, 'linked')).get(),
      ).toMatchObject({ email: null, passwordHash: null });
      expect(() =>
        db
          .insert(schema.users)
          .values({ id: 'duplicate', ...linked })
          .run(),
      ).toThrow();
    } finally {
      db.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
