import { describe, expect, it } from 'vitest';
import {
  SessionTokenSigner,
  splitSessionTokenArg,
  withSessionTokenArg,
} from '../src/session-token.js';
import { loadVaultKeyring } from '../src/vault.js';

const user = 'owner';
const session = '12345678-abcd-1234-abcd-123456789abc';
const otherSession = '22345678-abcd-1234-abcd-123456789abc';
const firstKey = Buffer.alloc(32, 1).toString('base64');
const secondKey = Buffer.alloc(32, 2).toString('base64');

function signer(id: string, key: string, previous?: string) {
  return new SessionTokenSigner(
    loadVaultKeyring({
      databasePath: ':memory:',
      env: { VAULT_KEY_ID: id, VAULT_MASTER_KEY: key, VAULT_PREVIOUS_KEYS: previous },
    }),
  );
}

describe('signed session codes', () => {
  const old = signer('old', firstKey);
  const rotated = signer('new', secondKey, `old:${firstKey}`);
  const removed = signer('new', secondKey);
  const code = old.sign(user, session);

  it('signs deterministically and verifies current and previous keys', () => {
    expect(code).toMatch(new RegExp(`^scp_${session}_[0-9a-f]{64}$`));
    expect(old.sign(user, session)).toBe(code);
    expect(old.verify(user, code)).toBe(session);
    expect(rotated.verify(user, code)).toBe(session);
    const updated = rotated.sign(user, session);
    expect(updated).not.toBe(code);
    expect(rotated.verify(user, updated)).toBe(session);
    expect(removed.verify(user, updated)).toBe(session);
  });

  it('rejects tampering, a different user, removed keys and malformed codes', () => {
    const tampered = `${code.slice(0, -1)}${code.endsWith('0') ? '1' : '0'}`;
    for (const invalid of [
      tampered,
      code.replace(session, otherSession),
      code.replace('scp_', 'bad_'),
      code.toUpperCase(),
      `${code}\n`,
      '',
      'scp_',
      123,
      null,
      undefined,
    ]) {
      expect(rotated.verify(user, invalid)).toBeNull();
    }
    expect(rotated.verify('another-user', code)).toBeNull();
    expect(removed.verify(user, code)).toBeNull();
    expect(() => rotated.sign(user, 'invalid')).toThrow('Invalid session ID');
  });
});

it('adds optional session_token to schemas and strips only an own argument', () => {
  const schema = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
  expect(withSessionTokenArg(schema)).toMatchObject({
    type: 'object',
    properties: { id: { type: 'string' }, session_token: { type: 'string' } },
    required: ['id'],
  });
  expect(schema.properties).not.toHaveProperty('session_token');
  expect(withSessionTokenArg({})).not.toHaveProperty('required');
  expect(splitSessionTokenArg({ id: session, session_token: null })).toEqual({
    present: true,
    token: null,
    args: { id: session },
  });
  for (const args of [Object.create({ session_token: 'inherited' }), {}, ['session_token'], null]) {
    expect(splitSessionTokenArg(args)).toEqual({ present: false, token: undefined, args });
  }
});
