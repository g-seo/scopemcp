import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';

export function nodeUi(webDist: string) {
  return (app: Hono) => {
    // Only /ui falls back to index.html. Unknown MCP, OAuth and API paths must stay 404.
    const stripPrefix = (path: string) => path.replace(/^\/ui/, '');
    app.get('/ui/*', serveStatic({ root: webDist, rewriteRequestPath: stripPrefix }));
    app.get('/ui/assets/*', (c) => c.notFound());
    app.get('/ui/*', serveStatic({ root: webDist, path: 'index.html' }));
  };
}
