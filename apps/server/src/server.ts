import { serve } from '@hono/node-server';
import { gdriveAdapter } from '@scopemcp/adapter-gdrive';
import { notionAdapter } from '@scopemcp/adapter-notion';
import { AdapterRegistry, loadVaultKeyring, type VaultKeyring } from '@scopemcp/core';
import { type NodeDatabase, openDatabase } from '@scopemcp/core/node';
import { createApp } from './app.js';
import type { Config } from './config.js';
import { nodeUi } from './node-ui.js';
import type { ProtocolLogger } from './protocol-debug.js';
import { createUpstreamServices } from './upstream.js';

export async function startServer(
  config: Pick<
    Config,
    'host' | 'port' | 'databasePath' | 'webDist' | 'publicBaseUrl' | 'notionMcpUrl'
  > &
    Partial<Pick<Config, 'approvalTtlMs' | 'debugProtocol' | 'google'>>,
  {
    now,
    vaultKeyring,
    adapters = new AdapterRegistry([notionAdapter, gdriveAdapter]),
    protocolLogger,
    fetch,
  }: {
    now?: () => number;
    /** Upstream fetch, for tests against local mocks. */
    fetch?: typeof globalThis.fetch;
    adapters?: AdapterRegistry;
    vaultKeyring?: VaultKeyring;
    protocolLogger?: ProtocolLogger;
  } = {},
): Promise<{ url: string; db: NodeDatabase; close(): Promise<void> }> {
  const db = openDatabase(config.databasePath);
  try {
    const { google, webDist, ...appConfig } = config;
    const upstream = createUpstreamServices({
      db,
      now,
      fetch,
      google,
      vaultKeyring:
        vaultKeyring ?? loadVaultKeyring({ databasePath: config.databasePath, env: process.env }),
    });
    const app = createApp({
      ...appConfig,
      registerUi: nodeUi(webDist),
      db,
      adapters,
      now,
      upstream,
      protocolLogger,
    });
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
