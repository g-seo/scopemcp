import { type Database, schema } from '@scopemcp/core';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { migrations } from './migrations.js';

export function openDurableDatabase(storage: DurableObjectStorage) {
  return drizzle(storage, { schema });
}

// Check that the Durable Object driver implements the shared database interface.
export function migrateDurableDatabase(db: ReturnType<typeof openDurableDatabase>): Promise<void> {
  return migrate(db satisfies Database, migrations);
}
