import { DurableObject } from 'cloudflare:workers';
import { createSessionCaps } from '@scopemcp/server';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import {
  legacyOwnedTables,
  legacyOwnerStatements,
} from '../../../../packages/core/test/support/legacy-owner-fixture.js';
import { runWriteGuardScenarios } from '../../../../packages/core/test/support/write-guard-scenarios.js';
import { migrateDurableDatabase, openDurableDatabase } from '../../src/db.js';
import { migrations } from '../../src/migrations.js';

interface ConformanceEnv {
  SCOPEMCP: DurableObjectNamespace<ConformanceDO>;
}

export class ConformanceDO extends DurableObject<ConformanceEnv> {
  private readonly db;

  constructor(ctx: DurableObjectState, env: ConformanceEnv) {
    super(ctx, env);
    this.db = openDurableDatabase(ctx.storage);
  }

  override async fetch(request: Request) {
    const storage = this.ctx.storage;
    if (new URL(request.url).pathname === '/upgrade') {
      await migrate(this.db, {
        ...migrations,
        journal: { ...migrations.journal, entries: migrations.journal.entries.slice(0, 3) },
      });
      for (const statement of legacyOwnerStatements) storage.sql.exec(statement);
      const readRows = () =>
        Object.fromEntries(
          legacyOwnedTables.map((table) => [
            table,
            storage.sql.exec(`SELECT * FROM ${table}`).toArray(),
          ]),
        );
      const before = readRows();
      await migrateDurableDatabase(this.db, storage);
      return Response.json({
        before,
        after: readRows(),
        owner: storage.sql.exec('SELECT id, notion_user_id_hash FROM users').one(),
        foreignKeys: storage.sql.exec('PRAGMA foreign_keys').one(),
        foreignKeyCheck: storage.sql.exec('PRAGMA foreign_key_check').toArray(),
      });
    }
    await migrateDurableDatabase(this.db, storage);
    const guards = runWriteGuardScenarios(this.db);
    const caps = createSessionCaps(this.db);
    const handle = caps.forSession('s1');
    await handle.grant('old-ref');
    const granted = await handle.has('old-ref');
    caps.clear('s1');
    await handle.grant('old-ref');
    await caps.forSession('s1').grant('new-ref');
    return Response.json({
      guards,
      capabilities: {
        granted,
        oldGrantRestored: caps.has('s1', 'old-ref'),
        oldHandleSeesNewGrant: await handle.has('new-ref'),
        newGrant: caps.has('s1', 'new-ref'),
      },
    });
  }
}

export default {
  fetch(request, env) {
    const stub = env.SCOPEMCP.get(env.SCOPEMCP.newUniqueId());
    return stub.fetch(request);
  },
} satisfies ExportedHandler<ConformanceEnv>;
