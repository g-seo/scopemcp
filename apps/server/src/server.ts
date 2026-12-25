import { serve } from '@hono/node-server';
import { notionAdapter } from '@scopemcp/adapter-notion';
import { AdapterRegistry, type Database, openDatabase } from '@scopemcp/core';
import { createApp } from './app.js';
import type { Config } from './config.js';

export async function startServer(
  config: Pick<Config, 'host' | 'port' | 'databasePath' | 'webDist' | 'publicBaseUrl'>,
  {
    now,
    adapters = new AdapterRegistry([notionAdapter]),
  }: { now?: () => number; adapters?: AdapterRegistry } = {},
): Promise<{ url: string; db: Database; close(): Promise<void> }> {
  const db = openDatabase(config.databasePath);
  try {
    const app = createApp({ ...config, db, adapters, now });
    return await new Promise((resolve, reject) => {
      const server = serve(
        { fetch: app.fetch, hostname: config.host, port: config.port },
        (address) => {
          server.off('error', reject);
          let closing: Promise<void> | undefined;
          resolve({
            url: `http://127.0.0.1:${address.port}`,
            db,
            close() {
              closing ??= new Promise<void>((resolve, reject) => {
                server.close((error) => {
                  db.$client.close();
                  if (error) reject(error);
                  else resolve();
                });
              });
              return closing;
            },
          });
        },
      );
      server.once('error', reject);
    });
  } catch (error) {
    db.$client.close();
    throw error;
  }
}
