import { loadVaultKeyring, type VaultKeyring } from '@scopemcp/core';
import { type GoogleConfig, publicOrigin, sharedConfig } from '@scopemcp/server';

export function workerConfig(env: WorkerVariables): {
  publicBaseUrl: string;
  vaultKeyring: VaultKeyring;
  google?: GoogleConfig;
} & Omit<ReturnType<typeof sharedConfig>, 'google'> {
  const { VAULT_KEY_ID, VAULT_MASTER_KEY, VAULT_PREVIOUS_KEYS, VAULT_MASTER_KEY_FILE } = env;
  if (VAULT_MASTER_KEY_FILE !== undefined) {
    throw new Error('VAULT_MASTER_KEY_FILE is unsupported on Workers');
  }
  if (!VAULT_MASTER_KEY?.trim()) {
    throw new Error('VAULT_MASTER_KEY Worker secret is required');
  }
  const base = env.PUBLIC_BASE_URL?.trim();
  if (!base) throw new Error('PUBLIC_BASE_URL is required on Workers');
  return {
    ...sharedConfig(env),
    publicBaseUrl: publicOrigin(base),
    vaultKeyring: loadVaultKeyring({
      databasePath: ':memory:',
      env: { VAULT_KEY_ID, VAULT_MASTER_KEY, VAULT_PREVIOUS_KEYS },
    }),
  };
}
