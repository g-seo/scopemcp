import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import SqliteDatabase from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { legacyOwnedTables, legacyOwnerStatements } from './legacy-owner-fixture.js';

export function createLegacyDatabase(path: string) {
  const migrationsFolder = mkdtempSync(join(tmpdir(), 'scopemcp-legacy-migrations-'));
  const client = new SqliteDatabase(path);
  try {
    cpSync(fileURLToPath(new URL('../../drizzle', import.meta.url)), migrationsFolder, {
      recursive: true,
    });
    const journalPath = join(migrationsFolder, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    journal.entries = journal.entries.slice(0, 3);
    writeFileSync(journalPath, JSON.stringify(journal));
    migrate(drizzle({ client }), { migrationsFolder });
    for (const statement of legacyOwnerStatements) client.exec(statement);
    return readOwnedRows(client);
  } finally {
    client.close();
    rmSync(migrationsFolder, { recursive: true, force: true });
  }
}

export function readOwnedRows(client: SqliteDatabase.Database) {
  return Object.fromEntries(
    legacyOwnedTables.map((table) => [table, client.prepare(`SELECT * FROM ${table}`).all()]),
  );
}
