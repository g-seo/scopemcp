import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import SqliteDatabase from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema.js';

// Same relative location from both src/db and dist/db.
const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));

export type NodeDatabase = ReturnType<typeof openDatabase>;

/** Opens the database, creates its folder if needed, and applies pending migrations. */
export function openDatabase(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });

  const client = new SqliteDatabase(path);
  try {
    client.pragma('journal_mode = WAL');
    client.pragma('foreign_keys = OFF');
    const db = drizzle({ client, schema });
    migrate(db, { migrationsFolder });
    client.pragma('foreign_keys = ON');
    if ((client.pragma('foreign_key_check') as unknown[]).length > 0) {
      throw new Error('Database foreign key check failed');
    }
    return db;
  } catch (error) {
    client.close();
    throw error;
  }
}
