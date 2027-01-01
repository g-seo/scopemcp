import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { isPlainObject } from './selector.js';
import type { VaultKeyring } from './vault.js';

export const REQUEST_STATE_TTL_MS = 600_000;
export const MAX_REQUEST_STATE_LENGTH = 8192;
const MAX_PLAINTEXT_BYTES = 4096;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const PREFIX = 'v1.';

export interface RequestStateBinding {
  userId: string;
  clientId: string;
  toolName: string;
  argsDigest: string;
  sessionId: string;
}

export interface RequestStatePayload {
  keys: string[];
  state: unknown;
}

/** Canonicalizes parsed JSON without changing the order of array elements. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    const fields = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${fields.join(',')}}`;
  }
  // JSON.parse can represent an out-of-range JSON number as Infinity. Reject it
  // rather than hashing it as null, which would match different handler arguments.
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Non-finite tool argument');
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('Tool arguments must be JSON');
  return serialized;
}

export function argumentsDigest(args: unknown): string {
  return createHash('sha256').update(canonicalJson(args)).digest('hex');
}

function deriveKey(key: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'scopemcp/mcp-request-state/v1', 32));
}

function aad({ userId, clientId, toolName, argsDigest, sessionId }: RequestStateBinding): Buffer {
  return Buffer.from(
    JSON.stringify([
      'scopemcp/mcp-request-state',
      1,
      userId,
      clientId,
      toolName,
      argsDigest,
      sessionId,
    ]),
  );
}

export class RequestStateSealer {
  private readonly current: Buffer;
  private readonly keys: Buffer[];

  constructor(keyring: VaultKeyring) {
    this.current = deriveKey(keyring.current.key);
    this.keys = [
      this.current,
      ...[...keyring.keys]
        .filter(([id]) => id !== keyring.current.id)
        .map(([, key]) => deriveKey(key)),
    ];
  }

  seal(binding: RequestStateBinding, { keys, state }: RequestStatePayload, now: number): string {
    const plaintext = Buffer.from(
      JSON.stringify({ v: 1, exp: now + REQUEST_STATE_TTL_MS, keys, state: state ?? null }),
    );
    if (plaintext.length > MAX_PLAINTEXT_BYTES) throw new Error('Request state is too large');
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.current, iv);
    cipher.setAAD(aad(binding));
    const sealed = Buffer.concat([
      iv,
      cipher.update(plaintext),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return PREFIX + sealed.toString('base64url');
  }

  open(binding: RequestStateBinding, token: unknown, now: number): RequestStatePayload | null {
    if (
      !Number.isFinite(now) ||
      typeof token !== 'string' ||
      token.length > MAX_REQUEST_STATE_LENGTH ||
      !token.startsWith(PREFIX)
    ) {
      return null;
    }
    const encoded = token.slice(PREFIX.length);
    const sealed = Buffer.from(encoded, 'base64url');
    if (
      sealed.length <= IV_BYTES + TAG_BYTES ||
      sealed.length > IV_BYTES + MAX_PLAINTEXT_BYTES + TAG_BYTES ||
      sealed.toString('base64url') !== encoded
    ) {
      return null;
    }
    const iv = sealed.subarray(0, IV_BYTES);
    const ciphertext = sealed.subarray(IV_BYTES, -TAG_BYTES);
    const tag = sealed.subarray(-TAG_BYTES);
    const associatedData = aad(binding);
    for (const key of this.keys) {
      let payload: unknown;
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(associatedData);
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        payload = JSON.parse(plaintext.toString('utf8'));
      } catch {
        continue;
      }
      if (
        !isPlainObject(payload) ||
        payload.v !== 1 ||
        typeof payload.exp !== 'number' ||
        !Number.isSafeInteger(payload.exp) ||
        now >= payload.exp ||
        payload.exp - now > REQUEST_STATE_TTL_MS ||
        !Array.isArray(payload.keys) ||
        !payload.keys.every((key) => typeof key === 'string') ||
        !Object.hasOwn(payload, 'state')
      ) {
        return null;
      }
      return { keys: payload.keys, state: payload.state };
    }
    return null;
  }
}
