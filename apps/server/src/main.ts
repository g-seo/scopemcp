import { notionAdapter } from '@scopemcp/adapter-notion';
import { AdapterRegistry } from '@scopemcp/core';
import { loadConfig } from './config.js';
import { startServer } from './server.js';

const config = loadConfig();
const adapters = new AdapterRegistry([notionAdapter]);
const server = await startServer(config, { adapters });

console.log(`ScopeMCP listening on ${config.host}:${config.port}`);
console.log(`Public URL: ${config.publicBaseUrl}`);
console.log(`MCP endpoint: ${config.publicBaseUrl}/mcp`);
console.log(`Adapters: ${adapters.ids().join(', ')}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close().catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}
