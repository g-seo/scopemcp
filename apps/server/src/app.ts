import { serveStatic } from '@hono/node-server/serve-static';
import type { Database } from '@scopemcp/core';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';

export interface AppDependencies {
  db: Database;
  /** Absolute path of the built web UI. */
  webDist: string;
}

export function createApp({ db, webDist }: AppDependencies): Hono {
  const app = new Hono();

  app.get('/healthz', (c) => {
    try {
      db.get(sql`select 1`);
      return c.json({ status: 'ok' });
    } catch {
      return c.json({ status: 'unavailable' }, 503);
    }
  });

  app.get('/', (c) => c.redirect('/ui/'));

  // Only /ui falls back to index.html. Unknown MCP, OAuth and API paths must stay 404.
  const stripPrefix = (path: string) => path.replace(/^\/ui/, '');
  app.get('/ui/*', serveStatic({ root: webDist, rewriteRequestPath: stripPrefix }));
  app.get('/ui/assets/*', (c) => c.notFound());
  app.get('/ui/*', serveStatic({ root: webDist, path: 'index.html' }));

  app.notFound((c) => c.json({ error: 'not_found' }, 404));

  return app;
}
