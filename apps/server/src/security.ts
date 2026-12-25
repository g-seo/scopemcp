import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function pkceChallengeS256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

const scryptOptions = { N: 16384, r: 8, p: 1 };
const passwordFormat = 'scrypt$16384$8$1';

function derivePassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, scryptOptions, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derivePassword(password, salt);
  return `${passwordFormat}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const fields = stored.split('$');
  const salt = fields[4];
  const hash = fields[5];
  if (
    fields.length !== 6 ||
    fields.slice(0, 4).join('$') !== passwordFormat ||
    !salt ||
    !/^[A-Za-z0-9_-]{22}$/.test(salt) ||
    !hash ||
    !/^[A-Za-z0-9_-]{86}$/.test(hash)
  )
    return false;
  const derived = await derivePassword(password, Buffer.from(salt, 'base64url'));
  return safeEqual(hash, derived.toString('base64url'));
}

let dummyPasswordHash: Promise<string> | undefined;

export function DUMMY_PASSWORD_HASH(): Promise<string> {
  dummyPasswordHash ??= hashPassword(randomToken());
  return dummyPasswordHash;
}
