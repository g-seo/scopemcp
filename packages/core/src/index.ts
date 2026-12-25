export { AdapterRegistry } from './adapter-registry.js';
export { type Database, openDatabase } from './db/client.js';
export * as schema from './db/schema.js';
export { upstreamUrl } from './upstream-http.js';
export { UpstreamConnector, UpstreamOAuthStateError } from './upstream-oauth.js';
export {
  createScopedUpstreamInvoker,
  UpstreamAccessError,
  type UpstreamToolTransport,
  UpstreamTransport,
} from './upstream-transport.js';
export {
  loadVaultKeyring,
  TokenVault,
  type UpstreamCredentials,
  VaultDecryptionError,
  type VaultKey,
  type VaultKeyring,
  vaultKeyFilePath,
} from './vault.js';
