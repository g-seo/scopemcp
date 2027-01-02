import { loadVaultKeyring, type VaultKeyring } from '@scopemcp/core';
import { publicOrigin, sharedConfig } from '@scopemcp/server';

type WorkerConfig = ReturnType<typeof sharedConfig> & {
  publicBaseUrl?: string;
  vaultKeyring: VaultKeyring;
};

export function workerConfig(
  env: WorkerVariables,
):
  | { ok: true; config: WorkerConfig }
  | { ok: false; problems: string[]; setupCodeMissing: boolean } {
  const { VAULT_KEY_ID, VAULT_MASTER_KEY, VAULT_PREVIOUS_KEYS, VAULT_MASTER_KEY_FILE } = env;
  const setupCodeMissing = !env.SETUP_CODE?.trim();
  const problems: string[] = [];
  let vaultKeyring: VaultKeyring | undefined;
  if (VAULT_MASTER_KEY_FILE !== undefined) {
    problems.push(
      'VAULT_MASTER_KEY_FILE is unsupported on Workers. Remove it and set the VAULT_MASTER_KEY Worker secret.',
    );
  }
  if (!VAULT_MASTER_KEY?.trim()) {
    problems.push('The VAULT_MASTER_KEY Worker secret is not set.');
  } else {
    try {
      vaultKeyring = loadVaultKeyring({
        databasePath: ':memory:',
        env: { VAULT_KEY_ID, VAULT_MASTER_KEY, VAULT_PREVIOUS_KEYS },
      });
    } catch {
      problems.push(
        'The VAULT_MASTER_KEY Worker secret is invalid (or VAULT_PREVIOUS_KEYS / VAULT_KEY_ID is invalid). VAULT_MASTER_KEY must be 32 random bytes encoded as base64 or hex.',
      );
    }
  }

  let shared: ReturnType<typeof sharedConfig> | undefined;
  let publicBaseUrl: string | undefined;
  try {
    shared = sharedConfig({ ...env, SETUP_CODE: setupCodeMissing ? undefined : env.SETUP_CODE });
  } catch (error) {
    // The shared parsers report variable names and expected formats.
    problems.push(error instanceof Error ? error.message : 'Invalid Worker configuration.');
  }
  try {
    const base = env.PUBLIC_BASE_URL?.trim();
    if (base) publicBaseUrl = publicOrigin(base);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : 'Invalid PUBLIC_BASE_URL.');
  }
  if (!vaultKeyring || !shared || problems.length) return { ok: false, problems, setupCodeMissing };
  return { ok: true, config: { ...shared, publicBaseUrl, vaultKeyring } };
}
