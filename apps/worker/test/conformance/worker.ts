import { DurableObject } from 'cloudflare:workers';
import { createSessionCaps } from '@scopemcp/server';
import { runWriteGuardScenarios } from '../../../../packages/core/test/support/write-guard-scenarios.js';
import { migrateDurableDatabase, openDurableDatabase } from '../../src/db.js';

interface ConformanceEnv {
  SCOPEMCP: DurableObjectNamespace<ConformanceDO>;
}

export class ConformanceDO extends DurableObject<ConformanceEnv> {
  private readonly db;

  constructor(ctx: DurableObjectState, env: ConformanceEnv) {
    super(ctx, env);
    this.db = openDurableDatabase(ctx.storage);
    void ctx.blockConcurrencyWhile(() => migrateDurableDatabase(this.db));
  }

  override async fetch() {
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
