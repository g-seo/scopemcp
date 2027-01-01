import { type Database, schema } from '@scopemcp/core';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { migrations } from './migrations.js';

export function openDurableDatabase(storage: DurableObjectStorage) {
  return drizzle(storage, { schema });
}

// Check that the Durable Object driver implements the shared database interface.
export async function migrateDurableDatabase(
  db: ReturnType<typeof openDurableDatabase>,
  storage: DurableObjectStorage,
): Promise<void> {
  await migrate(db satisfies Database, migrations);
  storage.sql.exec('PRAGMA foreign_keys = ON');
  if (storage.sql.exec('PRAGMA foreign_key_check').toArray().length > 0) {
    throw new Error('Database foreign key check failed');
  }
}
