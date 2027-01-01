import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { isPlainObject } from './selector.js';
import type { WorkSessionBindingKind } from './session-resolver.js';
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

class SealedPayload {
  private readonly keys: [Buffer, ...Buffer[]];

  constructor(
    keyring: VaultKeyring,
    domain: string,
    private readonly prefix: string,
    private readonly maxLength: number,
  ) {
    const derive = (key: Buffer) =>
      Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), `${domain}/v1`, 32));
    this.keys = [
      derive(keyring.current.key),
      ...[...keyring.keys]
        .filter(([id]) => id !== keyring.current.id)
        .map(([, key]) => derive(key)),
    ];
  }

  seal(plaintext: Buffer, associatedData: Buffer): string {
    if (plaintext.length > MAX_PLAINTEXT_BYTES) throw new Error('Sealed payload is too large');
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.keys[0], iv);
    cipher.setAAD(associatedData);
    const sealed = Buffer.concat([
      iv,
      cipher.update(plaintext),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const token = this.prefix + sealed.toString('base64url');
    if (token.length > this.maxLength) throw new Error('Sealed payload is too large');
    return token;
  }

  open(token: unknown, associatedData: Buffer): Buffer | null {
    if (
      typeof token !== 'string' ||
      token.length > this.maxLength ||
      !token.startsWith(this.prefix)
    ) {
      return null;
    }
    const encoded = token.slice(this.prefix.length);
    const sealed = Buffer.from(encoded, 'base64url');
    if (
      sealed.length <= IV_BYTES + TAG_BYTES ||
      sealed.length > IV_BYTES + MAX_PLAINTEXT_BYTES + TAG_BYTES ||
      sealed.toString('base64url') !== encoded
    )
      return null;

    const iv = sealed.subarray(0, IV_BYTES);
    const ciphertext = sealed.subarray(IV_BYTES, -TAG_BYTES);
    const tag = sealed.subarray(-TAG_BYTES);
    for (const key of this.keys) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(associatedData);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } catch {}
    }
    return null;
  }
}

function parsePayload(plaintext: Buffer): unknown {
  try {
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    return null;
  }
}

function unexpired(
  payload: unknown,
  now: number,
): payload is Record<string, unknown> & { exp: number } {
  return (
    isPlainObject(payload) &&
    payload.v === 1 &&
    typeof payload.exp === 'number' &&
    Number.isSafeInteger(payload.exp) &&
    Number.isFinite(now) &&
    now < payload.exp
  );
}

export class RequestStateSealer {
  private readonly payloads: SealedPayload;

  constructor(keyring: VaultKeyring) {
    this.payloads = new SealedPayload(
      keyring,
      'scopemcp/mcp-request-state',
      PREFIX,
      MAX_REQUEST_STATE_LENGTH,
    );
  }

  seal(binding: RequestStateBinding, { keys, state }: RequestStatePayload, now: number): string {
    return this.payloads.seal(
      Buffer.from(
        JSON.stringify({ v: 1, exp: now + REQUEST_STATE_TTL_MS, keys, state: state ?? null }),
      ),
      aad(binding),
    );
  }

  open(binding: RequestStateBinding, token: unknown, now: number): RequestStatePayload | null {
    const plaintext = this.payloads.open(token, aad(binding));
    if (!plaintext) return null;
    const payload = parsePayload(plaintext);
    if (
      !unexpired(payload, now) ||
      payload.exp - now > REQUEST_STATE_TTL_MS ||
      !Array.isArray(payload.keys) ||
      !payload.keys.every((key) => typeof key === 'string') ||
      !Object.hasOwn(payload, 'state')
    )
      return null;
    return { keys: payload.keys, state: payload.state };
  }
}

export interface StatusTicketBinding {
  kind: WorkSessionBindingKind;
  key: string;
}

export interface StatusTicketPayload {
  ref: { kind: 'bind'; ticketHash: string } | { kind: 'approval'; requestId: string };
  binding: StatusTicketBinding;
}

const STATUS_DOMAIN = 'scopemcp/mcp-status-ticket';
const statusAad = (userId: string) => Buffer.from(JSON.stringify([STATUS_DOMAIN, 1, userId]));

export class StatusTicketSealer {
  private readonly payloads: SealedPayload;

  constructor(keyring: VaultKeyring) {
    this.payloads = new SealedPayload(keyring, STATUS_DOMAIN, 'st1.', 2048);
  }

  seal(userId: string, { ref, binding }: StatusTicketPayload, exp: number): string {
    // Keep the exact host key within the ticket limit even when JSON escaping would
    // expand a 512-character binding. The JSON header cannot contain a literal newline.
    const header = Buffer.from(`${JSON.stringify({ v: 1, exp, ref, kind: binding.kind })}\n`);
    const plaintext = Buffer.concat([header, Buffer.from(binding.key, 'utf16le')]);
    return this.payloads.seal(plaintext, statusAad(userId));
  }

  open(userId: string, token: unknown, now: number): StatusTicketPayload | null {
    const plaintext = this.payloads.open(token, statusAad(userId));
    if (!plaintext) return null;
    const separator = plaintext.indexOf(0x0a);
    if (separator < 0) return null;
    const keyBytes = plaintext.subarray(separator + 1);
    if (keyBytes.length === 0 || keyBytes.length > 1024 || keyBytes.length % 2 !== 0) return null;
    const payload = parsePayload(plaintext.subarray(0, separator));
    if (!unexpired(payload, now) || !isPlainObject(payload.ref)) return null;
    const { kind, ref } = payload;
    const key = keyBytes.toString('utf16le');
    if (
      kind !== 'anthropic_session' &&
      kind !== 'openai_session' &&
      kind !== 'profile_url' &&
      kind !== 'signed_token'
    ) {
      return null;
    }
    if (
      ref.kind === 'bind' &&
      typeof ref.ticketHash === 'string' &&
      /^[a-f0-9]{64}$/.test(ref.ticketHash)
    ) {
      return { ref: { kind: 'bind', ticketHash: ref.ticketHash }, binding: { kind, key } };
    }
    if (
      ref.kind === 'approval' &&
      typeof ref.requestId === 'string' &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(ref.requestId)
    ) {
      return { ref: { kind: 'approval', requestId: ref.requestId }, binding: { kind, key } };
    }
    return null;
  }
}
