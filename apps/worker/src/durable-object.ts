import { DurableObject } from 'cloudflare:workers';
import { gdriveAdapter } from '@scopemcp/adapter-gdrive';
import { notionAdapter } from '@scopemcp/adapter-notion';
import { AdapterRegistry } from '@scopemcp/core';
import { createApp, createUpstreamServices } from '@scopemcp/server';
import type { Hono } from 'hono';
import { workerConfig } from './config.js';
import { migrateDurableDatabase, openDurableDatabase } from './db.js';
import { assetsUi } from './ui.js';

export class ScopeMcpDurableObject extends DurableObject<Env> {
  private app?: Hono;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const db = openDurableDatabase(ctx.storage);
      await migrateDurableDatabase(db, ctx.storage);
      let config: ReturnType<typeof workerConfig>;
      try {
        config = workerConfig(env);
      } catch {
        // Configuration can include secrets. Return a fixed error without echoing inputs.
        return;
      }
      this.app = createApp({
        ...config,
        db,
        adapters: new AdapterRegistry([notionAdapter, gdriveAdapter]),
        upstream: createUpstreamServices({
          db,
          vaultKeyring: config.vaultKeyring,
          google: config.google,
          fetch: (input, init) => globalThis.fetch(input, init),
        }),
        registerUi: assetsUi(env.ASSETS),
      });
    });
  }

  override fetch(request: Request): Response | Promise<Response> {
    return (
      this.app?.fetch(request) ?? Response.json({ error: 'server_misconfigured' }, { status: 503 })
    );
  }
}
