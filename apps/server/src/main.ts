import { serve } from '@hono/node-server';
import { notionAdapter } from '@scopemcp/adapter-notion';
import { AdapterRegistry, openDatabase } from '@scopemcp/core';
import { createApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const adapters = new AdapterRegistry([notionAdapter]);
const db = openDatabase(config.databasePath);
const app = createApp({ db, webDist: config.webDist });

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`ScopeMCP listening on http://${config.host}:${info.port}`);
  console.log(`Adapters: ${adapters.ids().join(', ')}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => db.$client.close());
  });
}
