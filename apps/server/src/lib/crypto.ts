import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

const SCRYPT_KEY_LEN = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };

export function newId(): string {
  return crypto.randomUUID();
}

export function sha256(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function generateToken(prefix: string, byteLength = 32): string {
  return `${prefix}_${crypto.randomBytes(byteLength).toString('base64url')}`;
}

export function generateRegistrationCode(): string {
  // Human-friendly uppercase code without confusing 0/O/1/I characters
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (let i = 0; i < bytes.length; i += 1) {
    raw += alphabet[bytes[i] % alphabet.length];
  }
  return `TB-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(
    password,
    salt,
    SCRYPT_KEY_LEN,
  )) as Buffer;
  return `scrypt$${SCRYPT_OPTIONS.N}$${SCRYPT_OPTIONS.r}$${SCRYPT_OPTIONS.p}$${salt}$${derived.toString('hex')}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }
  const salt = parts[4];
  const expectedHex = parts[5];
  if (!salt || !expectedHex) {
    return false;
  }
  const expected = Buffer.from(expectedHex, 'hex');
  const derived = (await scryptAsync(password, salt, expected.length)) as Buffer;
  if (derived.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(derived, expected);
}

export function slugify(input: string, fallback = 'team'): string {
  const ascii = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return ascii.length >= 2 ? ascii : `${fallback}-${crypto.randomBytes(3).toString('hex')}`;
}

export const SKILL_SIGNING_KEY_HKDF_INFO = 'tboat-skill-signing-key-v1';

function deriveAes256Key(secret: string, info: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.alloc(0),
      Buffer.from(info, 'utf8'),
      32,
    ),
  );
}

/**
 * Encrypts sensitive server-side secrets (e.g. Ed25519 private keys stored in `server_state`)
 * with AES-256-GCM using a 32-byte key derived from `secret` via HKDF-SHA256.
 */
export function encryptSecretValue(
  plaintext: string,
  secret: string,
  info = SKILL_SIGNING_KEY_HKDF_INFO,
): string {
  const key = deriveAes256Key(secret, info);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    'aes-256-gcm',
    'v1',
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('$');
}

export function decryptSecretValue(
  encoded: string,
  secret: string,
  info = SKILL_SIGNING_KEY_HKDF_INFO,
): string {
  const parts = encoded.split('$');
  if (parts.length !== 5 || parts[0] !== 'aes-256-gcm' || parts[1] !== 'v1') {
    throw new Error('Unsupported encrypted secret format');
  }
  const iv = Buffer.from(parts[2]!, 'base64url');
  const tag = Buffer.from(parts[3]!, 'base64url');
  const ciphertext = Buffer.from(parts[4]!, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid AES-256-GCM envelope parameters');
  }
  const key = deriveAes256Key(secret, info);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
