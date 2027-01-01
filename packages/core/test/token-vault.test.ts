import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/node.js';
import {
  loadVaultKeyring,
  schema,
  TokenVault,
  type UpstreamCredentials,
  VaultDecryptionError,
  vaultKeyFilePath,
} from '../src/index.js';

const credentials: UpstreamCredentials = {
  accessToken: 'at-PLAINTEXT-123',
  refreshToken: 'rt-PLAINTEXT-456',
  expiresAt: 123456,
  mcpEndpoint: 'https://mcp.notion.com/mcp',
  resource: 'https://mcp.notion.com/mcp',
  tokenEndpoint: 'https://mcp.notion.com/token',
  scope: null,
  client: { clientId: 'client', clientSecret: null, authMethod: 'none' },
};
const rows = schema.upstreamCredentials;

describe('TokenVault', () => {
  let dir: string;
  let databasePath: string;
  let db: ReturnType<typeof openDatabase>;
  let vault: TokenVault;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'scopemcp-vault-'));
    databasePath = join(dir, 'scope.db');
    db = openDatabase(databasePath);
    db.insert(schema.users)
      .values(
        ['u1', 'u2'].map((id) => ({
          id,
          email: `${id}@example.com`,
          passwordHash: 'test',
          createdAt: 1,
        })),
      )
      .run();
    vault = new TokenVault(db, loadVaultKeyring({ databasePath }));
    vault.saveCredentials('u1', 'notion', credentials, 1);
  });

  afterEach(() => {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists a private raw key and keeps plaintext out of SQLite across reopen', () => {
    const keyPath = vaultKeyFilePath(databasePath);
    expect(statSync(keyPath).size).toBe(32);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    const key = readFileSync(keyPath);
    function expectNoPlaintext() {
      for (const file of readdirSync(dir).filter((name) =>
        /^scope\.db(?:-wal|-shm)?$/.test(name),
      )) {
        const bytes = readFileSync(join(dir, file));
        expect(bytes.includes('at-PLAINTEXT-123')).toBe(false);
        expect(bytes.includes('rt-PLAINTEXT-456')).toBe(false);
      }
    }
    expectNoPlaintext();
    db.$client.close();
    expectNoPlaintext();
    db = openDatabase(databasePath);
    const reopened = new TokenVault(db, loadVaultKeyring({ databasePath }));
    expect(reopened.loadCredentials('u1', 'notion')?.credentials).toEqual(credentials);
    expect(readFileSync(keyPath)).toEqual(key);
  });

  it('reads historical keys and uses the current ID on the next save', () => {
    vault.saveCredentials('u2', 'notion', credentials, 1);
    const oldKey = readFileSync(vaultKeyFilePath(databasePath)).toString('base64');
    const env = { VAULT_MASTER_KEY: randomBytes(32).toString('base64'), VAULT_KEY_ID: 'k2' };
    const rotated = new TokenVault(
      db,
      loadVaultKeyring({
        databasePath,
        env: {
          ...env,
          VAULT_PREVIOUS_KEYS: `default:${oldKey}`,
        },
      }),
    );
    expect(rotated.loadCredentials('u1', 'notion')?.credentials).toEqual(credentials);
    rotated.saveCredentials('u1', 'notion', credentials, 2);
    const currentOnly = new TokenVault(db, loadVaultKeyring({ databasePath, env }));
    const loaded = currentOnly.loadCredentials('u1', 'notion');
    expect(loaded?.keyId).toBe('k2');
    expect(JSON.parse(loaded?.version ?? '').key_id).toBe('k2');
    expect(loaded?.credentials).toEqual(credentials);
    expect(() => currentOnly.loadCredentials('u2', 'notion')).toThrow(VaultDecryptionError);
  });

  it.skipIf(process.platform === 'win32')(
    'enforces private permissions on the generated vault key only',
    () => {
      const keyPath = vaultKeyFilePath(databasePath);
      const key = readFileSync(keyPath);
      for (const mode of [0o600, 0o400]) {
        chmodSync(keyPath, mode);
        expect(loadVaultKeyring({ databasePath }).current.key).toEqual(key);
      }
      for (const mode of [0o640, 0o604, 0o660, 0o666, 0o644]) {
        chmodSync(keyPath, mode);
        expect(() => loadVaultKeyring({ databasePath })).toThrow(/group or others/);
      }
      const secret = join(dir, 'secret.key');
      writeFileSync(secret, key.toString('base64'));
      chmodSync(secret, 0o644);
      for (const file of [secret, keyPath]) {
        expect(
          loadVaultKeyring({ databasePath, env: { VAULT_MASTER_KEY_FILE: file } }).current.key,
        ).toEqual(key);
      }
      chmodSync(keyPath, 0o600);
    },
  );

  it('loads credentials with an optional revocation endpoint', () => {
    expect(vault.loadCredentials('u1', 'notion')?.credentials).toEqual(credentials);
    const revocationEndpoint = 'https://mcp.notion.com/token';
    vault.saveCredentials('u1', 'notion', { ...credentials, revocationEndpoint }, 2);
    expect(vault.loadCredentials('u1', 'notion')?.credentials.revocationEndpoint).toBe(
      revocationEndpoint,
    );

    const { keyId, blob } = vault.encrypt('u1', 'notion', {
      ...credentials,
      revocationEndpoint: 42,
    });
    db.update(rows).set({ keyId, encryptedBlob: blob }).run();
    expect(() => vault.loadCredentials('u1', 'notion')).toThrow(VaultDecryptionError);
  });

  it('round-trips Google credentials with a null resource and an account fingerprint', () => {
    const gcp: UpstreamCredentials = {
      accessToken: 'ya29.PLAINTEXT-gcp',
      refreshToken: '1//PLAINTEXT-gcp',
      expiresAt: 999,
      scope: 'https://www.googleapis.com/auth/drive.readonly openid',
      mcpEndpoint: 'https://drivemcp.googleapis.com/mcp/v1',
      resource: null,
      tokenEndpoint: 'https://oauth2.googleapis.com/token',
      revocationEndpoint: 'https://oauth2.googleapis.com/revoke',
      client: {
        clientId: 'gcp-client',
        clientSecret: 'gcp-secret',
        authMethod: 'client_secret_post',
      },
      accountKeyHash: 'a'.repeat(64),
    };
    vault.saveCredentials('u1', 'gdrive', gcp, 2);
    expect(vault.loadCredentials('u1', 'gdrive')?.credentials).toEqual(gcp);
    db.$client.close();
    db = openDatabase(databasePath);
    vault = new TokenVault(db, loadVaultKeyring({ databasePath }));
    expect(vault.loadCredentials('u1', 'gdrive')?.credentials).toEqual(gcp);
    // Legacy Notion credentials without a fingerprint or revocation endpoint still load.
    expect(vault.loadCredentials('u1', 'notion')?.credentials).toEqual(credentials);
    for (const raw of ['ya29.PLAINTEXT-gcp', '1//PLAINTEXT-gcp', 'gcp-secret']) {
      expect(JSON.stringify(db.select().from(rows).all())).not.toContain(raw);
    }

    const invalid: Record<string, unknown>[] = [
      { resource: 42 },
      { resource: undefined },
      { accountKeyHash: 'A'.repeat(64) },
      { accountKeyHash: 'a'.repeat(63) },
      { accountKeyHash: 'g'.repeat(64) },
      { accountKeyHash: null },
      { accountKeyHash: 'google-subject-1' },
    ];
    for (const mutation of invalid) {
      const { keyId, blob } = vault.encrypt('u1', 'gdrive', { ...gcp, ...mutation });
      db.update(rows)
        .set({ keyId, encryptedBlob: blob })
        .where(and(eq(rows.userId, 'u1'), eq(rows.adapterId, 'gdrive')))
        .run();
      expect(() => vault.loadCredentials('u1', 'gdrive')).toThrow(VaultDecryptionError);
    }
  });

  it('rejects modified envelopes and ciphertext copied to another owner or adapter', () => {
    const row = db.select().from(rows).get();
    if (!row) throw new Error('Missing credential');
    const envelope = JSON.parse(row.encryptedBlob);
    const owner = and(eq(rows.userId, 'u1'), eq(rows.adapterId, 'notion'));
    const mutations: Record<string, unknown>[] = [
      { v: 2 },
      { alg: 'other' },
      { key_id: 'different' },
    ];
    for (const field of ['data', 'tag', 'iv']) {
      const bytes = Buffer.from(envelope[field], 'base64url');
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      mutations.push({ [field]: bytes.toString('base64url') });
    }
    for (const mutation of mutations) {
      db.update(rows)
        .set({ encryptedBlob: JSON.stringify({ ...envelope, ...mutation }) })
        .where(owner)
        .run();
      expect(() => vault.loadCredentials('u1', 'notion')).toThrow(VaultDecryptionError);
    }
    db.update(rows)
      .set({ encryptedBlob: row.encryptedBlob, keyId: 'different' })
      .where(owner)
      .run();
    expect(() => vault.loadCredentials('u1', 'notion')).toThrow(VaultDecryptionError);
    db.insert(rows)
      .values([
        { ...row, userId: 'u2' },
        { ...row, adapterId: 'other' },
      ])
      .run();
    expect(() => vault.loadCredentials('u2', 'notion')).toThrow(VaultDecryptionError);
    expect(() => vault.loadCredentials('u1', 'other')).toThrow(VaultDecryptionError);
  });

  it('validates key sources and supports raw files, hex and ephemeral keys', () => {
    const file = vaultKeyFilePath(databasePath);
    const load = (env: Record<string, string>) => loadVaultKeyring({ databasePath, env });
    const key = readFileSync(file);
    expect(load({ VAULT_MASTER_KEY_FILE: file }).current.key).toEqual(key);
    expect(load({ VAULT_MASTER_KEY: key.toString('hex') }).current.key).toEqual(key);
    expect(() => load({ VAULT_MASTER_KEY_FILE: file, VAULT_MASTER_KEY: 'secret' })).toThrow(
      /only one/,
    );
    expect(() => load({ VAULT_MASTER_KEY: 'short-secret' })).toThrow(
      /^VAULT_MASTER_KEY must be 32 bytes as base64 or hex$/,
    );
    expect(() => load({ VAULT_PREVIOUS_KEYS: `default:${key.toString('base64')}` })).toThrow(
      /Duplicate/,
    );
    const ephemeral = () => loadVaultKeyring({ databasePath: ':memory:' }).current.key;
    expect(ephemeral()).not.toEqual(ephemeral());
  });
});
