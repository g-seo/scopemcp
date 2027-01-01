import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { upstreamCredentials as rows } from './db/schema.js';

export interface VaultKey {
  id: string;
  key: Buffer;
}

export interface VaultKeyring {
  current: VaultKey;
  keys: ReadonlyMap<string, Buffer>;
}

export interface UpstreamClient {
  clientId: string;
  clientSecret: string | null;
  authMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
}

export interface UpstreamCredentials {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  scope: string | null;
  mcpEndpoint: string;
  /** RFC 8707 resource indicator. Null for upstreams without one, such as Google OAuth 2.0. */
  resource: string | null;
  tokenEndpoint: string;
  revocationEndpoint?: string | null;
  client: UpstreamClient;
  /** Opaque sha256(sub) hex fingerprint of the verified upstream account. Never the raw sub. */
  accountKeyHash?: string;
  /**
   * Random ID of the OAuth connection that issued this credential. A new one is set on every
   * completed authorization and kept across refreshes, so an account pin detects intervening
   * reconnects even when the account fingerprint matches again (D7).
   */
  connectionId?: string;
}

export function vaultKeyFilePath(databasePath: string): string {
  return `${databasePath}.vault.key`;
}

function decodeKey(value: string): Buffer {
  if (/^[a-f0-9]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  if (/^(?:[A-Za-z0-9+/]{43}|[A-Za-z0-9_-]{43})=?$/.test(value)) {
    const key = Buffer.from(value, 'base64');
    const canonical = key.toString('base64').replace(/=+$/, '');
    if (value.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/') === canonical) {
      return key;
    }
  }
  throw new Error('VAULT_MASTER_KEY must be 32 bytes as base64 or hex');
}

function checkedKeyId(id: string): string {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error('Invalid vault key ID');
  return id;
}

function isFileError(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function readGeneratedKey(path: string): Buffer {
  const fd = openSync(path, 'r');
  try {
    if (process.platform !== 'win32' && (fstatSync(fd).mode & 0o077) !== 0) {
      throw new Error(
        `Generated vault key file ${path} must not be accessible by group or others (run chmod 600)`,
      );
    }
    const key = readFileSync(fd);
    if (key.length !== 32) throw new Error('Generated vault key file must contain 32 bytes');
    return key;
  } finally {
    closeSync(fd);
  }
}

function readOrCreateKey(path: string): Buffer {
  try {
    return readGeneratedKey(path);
  } catch (error) {
    if (!isFileError(error, 'ENOENT')) throw error;
  }

  // Publish the complete key atomically so simultaneous startups see the same 32 bytes.
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.${randomUUID()}`;
  const key = randomBytes(32);
  writeFileSync(tempPath, key, { mode: 0o600, flag: 'wx', flush: true });
  try {
    linkSync(tempPath, path);
    return key;
  } catch (error) {
    if (!isFileError(error, 'EEXIST')) throw error;
    return readGeneratedKey(path);
  } finally {
    unlinkSync(tempPath);
  }
}

export function loadVaultKeyring({
  databasePath,
  env = {},
}: {
  databasePath: string;
  env?: Record<string, string | undefined>;
}): VaultKeyring {
  const { VAULT_MASTER_KEY: inline, VAULT_MASTER_KEY_FILE: file } = env;
  if (inline !== undefined && file !== undefined) {
    throw new Error('Set only one of VAULT_MASTER_KEY and VAULT_MASTER_KEY_FILE');
  }
  const id = checkedKeyId(env.VAULT_KEY_ID ?? 'default');
  const keys = new Map<string, Buffer>();
  for (const entry of env.VAULT_PREVIOUS_KEYS?.split(',') ?? []) {
    const separator = entry.indexOf(':');
    if (separator < 0) throw new Error('Invalid VAULT_PREVIOUS_KEYS entry');
    const previousId = checkedKeyId(entry.slice(0, separator));
    if (previousId === id || keys.has(previousId)) throw new Error('Duplicate vault key ID');
    keys.set(previousId, decodeKey(entry.slice(separator + 1)));
  }

  let key: Buffer;
  if (inline !== undefined) {
    key = decodeKey(inline);
  } else if (file !== undefined) {
    const bytes = readFileSync(file);
    key = bytes.length === 32 ? bytes : decodeKey(bytes.toString('utf8').trim());
  } else {
    key =
      databasePath === ':memory:'
        ? randomBytes(32)
        : readOrCreateKey(vaultKeyFilePath(databasePath));
  }
  keys.set(id, key);
  return { current: { id, key }, keys };
}

export class VaultDecryptionError extends Error {
  constructor() {
    super('Stored credential could not be decrypted');
  }
}

function aad(userId: string, context: string, keyId: string): Buffer {
  return Buffer.from(JSON.stringify(['scopemcp/vault', 1, keyId, userId, context]));
}

function decodeField(value: unknown, length?: number): Buffer {
  if (typeof value !== 'string') throw new VaultDecryptionError();
  const decoded = Buffer.from(value, 'base64url');
  if (
    decoded.toString('base64url') !== value ||
    (length !== undefined && length !== decoded.length)
  ) {
    throw new VaultDecryptionError();
  }
  return decoded;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isCredentials(value: unknown): value is UpstreamCredentials {
  if (!value || typeof value !== 'object') return false;
  const c = value as Partial<UpstreamCredentials>;
  return (
    typeof c.accessToken === 'string' &&
    c.accessToken.length > 0 &&
    isNullableString(c.refreshToken) &&
    (c.expiresAt === null || (typeof c.expiresAt === 'number' && Number.isFinite(c.expiresAt))) &&
    isNullableString(c.scope) &&
    typeof c.mcpEndpoint === 'string' &&
    isNullableString(c.resource) &&
    typeof c.tokenEndpoint === 'string' &&
    (c.accountKeyHash === undefined ||
      (typeof c.accountKeyHash === 'string' && /^[a-f0-9]{64}$/.test(c.accountKeyHash))) &&
    (c.revocationEndpoint === undefined || isNullableString(c.revocationEndpoint)) &&
    (c.connectionId === undefined ||
      (typeof c.connectionId === 'string' && c.connectionId !== '')) &&
    Boolean(
      c.client &&
        typeof c.client.clientId === 'string' &&
        isNullableString(c.client.clientSecret) &&
        (c.client.authMethod === 'none' ||
          ((c.client.authMethod === 'client_secret_basic' ||
            c.client.authMethod === 'client_secret_post') &&
            c.client.clientSecret)),
    )
  );
}

function owner(userId: string, adapterId: string) {
  return and(eq(rows.userId, userId), eq(rows.adapterId, adapterId));
}

export class TokenVault {
  constructor(
    private readonly db: Database,
    private readonly keyring: VaultKeyring,
  ) {}

  encrypt(userId: string, context: string, value: unknown): { keyId: string; blob: string } {
    const { id: keyId, key } = this.keyring.current;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(aad(userId, context, keyId));
    const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return {
      keyId,
      blob: JSON.stringify({
        v: 1,
        alg: 'aes-256-gcm',
        key_id: keyId,
        iv: iv.toString('base64url'),
        tag: cipher.getAuthTag().toString('base64url'),
        data: data.toString('base64url'),
      }),
    };
  }

  decrypt(userId: string, context: string, keyId: string, blob: string): unknown {
    try {
      const envelope = JSON.parse(blob);
      const key = this.keyring.keys.get(keyId);
      if (!key || envelope.v !== 1 || envelope.alg !== 'aes-256-gcm' || envelope.key_id !== keyId) {
        throw new VaultDecryptionError();
      }
      const decipher = createDecipheriv('aes-256-gcm', key, decodeField(envelope.iv, 12), {
        authTagLength: 16,
      });
      decipher.setAAD(aad(userId, context, keyId));
      decipher.setAuthTag(decodeField(envelope.tag, 16));
      return JSON.parse(
        Buffer.concat([decipher.update(decodeField(envelope.data)), decipher.final()]).toString(
          'utf8',
        ),
      );
    } catch {
      throw new VaultDecryptionError();
    }
  }

  private credentialValues(
    userId: string,
    adapterId: string,
    credentials: UpstreamCredentials,
    now: number,
  ) {
    const { keyId, blob } = this.encrypt(userId, adapterId, credentials);
    return { keyId, encryptedBlob: blob, status: 'active' as const, updatedAt: now };
  }

  saveCredentials(
    userId: string,
    adapterId: string,
    credentials: UpstreamCredentials,
    now: number,
  ): void {
    const values = this.credentialValues(userId, adapterId, credentials, now);
    this.db
      .insert(rows)
      .values({ userId, adapterId, ...values })
      .onConflictDoUpdate({ target: [rows.userId, rows.adapterId], set: values })
      .run();
  }

  replaceCredentials(
    userId: string,
    adapterId: string,
    credentials: UpstreamCredentials,
    now: number,
    expectedVersion?: string,
  ): boolean {
    return (
      this.db
        .update(rows)
        .set(this.credentialValues(userId, adapterId, credentials, now))
        .where(
          and(
            owner(userId, adapterId),
            eq(rows.status, 'active'),
            expectedVersion === undefined ? undefined : eq(rows.encryptedBlob, expectedVersion),
          ),
        )
        .returning({ userId: rows.userId })
        .all().length > 0
    );
  }

  loadCredentials(userId: string, adapterId: string) {
    const row = this.db.select().from(rows).where(owner(userId, adapterId)).get();
    if (!row) return null;
    const { status, keyId, encryptedBlob } = row;
    const credentials = this.decrypt(userId, adapterId, keyId, encryptedBlob);
    if (!isCredentials(credentials)) throw new VaultDecryptionError();
    return { status, keyId, credentials, version: encryptedBlob };
  }

  markReauthRequired(
    userId: string,
    adapterId: string,
    now: number,
    expectedVersion?: string,
  ): void {
    this.db
      .update(rows)
      .set({ status: 'reauth_required', updatedAt: now })
      .where(
        and(
          owner(userId, adapterId),
          expectedVersion === undefined ? undefined : eq(rows.encryptedBlob, expectedVersion),
        ),
      )
      .run();
  }

  deleteCredentials(userId: string, adapterId: string): void {
    this.db.delete(rows).where(owner(userId, adapterId)).run();
  }
}
