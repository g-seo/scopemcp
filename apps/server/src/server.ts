import { serve } from '@hono/node-server';
import { notionAdapter } from '@scopemcp/adapter-notion';
import {
  AdapterRegistry,
  type Database,
  loadVaultKeyring,
  openDatabase,
  type VaultKeyring,
} from '@scopemcp/core';
import { createApp } from './app.js';
import type { Config } from './config.js';
import type { ProtocolLogger } from './protocol-debug.js';
import { createUpstreamServices } from './upstream.js';

export async function startServer(
  config: Pick<
    Config,
    'host' | 'port' | 'databasePath' | 'webDist' | 'publicBaseUrl' | 'notionMcpUrl'
  > &
    Partial<Pick<Config, 'approvalTtlMs' | 'debugProtocol'>>,
  {
    now,
    vaultKeyring,
    adapters = new AdapterRegistry([notionAdapter]),
    protocolLogger,
  }: {
    now?: () => number;
    adapters?: AdapterRegistry;
    vaultKeyring?: VaultKeyring;
    protocolLogger?: ProtocolLogger;
  } = {},
): Promise<{ url: string; db: Database; close(): Promise<void> }> {
  const db = openDatabase(config.databasePath);
  try {
    const upstream = createUpstreamServices({
      db,
      now,
      vaultKeyring:
        vaultKeyring ?? loadVaultKeyring({ databasePath: config.databasePath, env: process.env }),
    });
    const app = createApp({ ...config, db, adapters, now, upstream, protocolLogger });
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
