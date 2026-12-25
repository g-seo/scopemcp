import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { isPlainObject } from './selector.js';
import type { VaultKeyring } from './vault.js';

export const SESSION_TOKEN_ARG = 'session_token';
const SESSION_ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SESSION_ID_PATTERN = new RegExp(`^${SESSION_ID}$`);
const TOKEN_PATTERN = new RegExp(`^scp_(${SESSION_ID})_([0-9a-f]{64})$`);

function deriveKey(key: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'scopemcp/session-token/v1', 32));
}

function mac(key: Buffer, userId: string, sessionId: string): Buffer {
  return createHmac('sha256', key)
    .update(JSON.stringify(['scopemcp/session-token', 1, userId, sessionId]))
    .digest();
}

export class SessionTokenSigner {
  private readonly current: Buffer;
  private readonly keys: Buffer[];

  constructor(keyring: VaultKeyring) {
    this.current = deriveKey(keyring.current.key);
    this.keys = [...keyring.keys.values()].map(deriveKey);
  }

  sign(userId: string, sessionId: string): string {
    if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error('Invalid session ID');
    return `scp_${sessionId}_${mac(this.current, userId, sessionId).toString('hex')}`;
  }

  verify(userId: string, token: unknown): string | null {
    if (typeof token !== 'string' || token.length !== 105) return null;
    const match = TOKEN_PATTERN.exec(token);
    if (!match) return null;
    const [, sessionId, signature] = match;
    if (!sessionId || !signature) return null;
    const provided = Buffer.from(signature, 'hex');
    let valid = false;
    for (const key of this.keys) {
      valid = timingSafeEqual(mac(key, userId, sessionId), provided) || valid;
    }
    return valid ? sessionId : null;
  }
}

export function withSessionTokenArg(inputSchema: Record<string, unknown>) {
  return {
    ...inputSchema,
    properties: {
      ...(isPlainObject(inputSchema.properties) ? inputSchema.properties : {}),
      [SESSION_TOKEN_ARG]: {
        type: 'string',
        description:
          'ScopeMCP signed session code (scp_...). Set it only when the user gave you one for this conversation; never invent it.',
      },
    },
  };
}

export function splitSessionTokenArg(args: unknown): {
  present: boolean;
  token: unknown;
  args: unknown;
} {
  if (!isPlainObject(args) || !Object.hasOwn(args, SESSION_TOKEN_ARG)) {
    return { present: false, token: undefined, args };
  }
  const { [SESSION_TOKEN_ARG]: token, ...remaining } = args;
  return { present: true, token, args: remaining };
}
