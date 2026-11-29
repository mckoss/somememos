// Random secrets and ids for accounts mode, from the operating system's
// CSPRNG. A secret (session id, client token, device code, sign-in state)
// carries 256 bits and is stored only as its SHA-256 digest; ids (accounts,
// clients, brain keys) carry 128 bits and are not secret.

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** A new secret: 32 random bytes, base64url (43 characters), with an optional prefix. */
export function newSecret(prefix = ''): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

/** The SHA-256 digest a secret is stored and looked up by. */
export function digest(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

/** True when two secrets are equal, compared in constant time (on their digests). */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

const BASE32 = '0123456789abcdefghjkmnpqrstvwxyz'; // Crockford, lower case

/** A new id: `prefix` and 26 lower-case Crockford base-32 characters (128 bits). */
export function newId(prefix: string): string {
  const bytes = randomBytes(17); // 136 bits; 26 groups of 5 use 130 of them
  let out = '';
  for (let i = 0; i < 26; i++) {
    const bit = i * 5;
    const pair = ((bytes[bit >> 3] as number) << 8) | (bytes[(bit >> 3) + 1] ?? 0);
    out += BASE32[(pair >> (11 - (bit & 7))) & 31];
  }
  return `${prefix}${out}`;
}

/** The letters of a device's user code: no vowels (no words) and none that look alike. */
export const USER_CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';

/** A user code for device approval: 8 letters as `XXXX-XXXX` (20^8, about 2^34.6). */
export function newUserCode(): string {
  let code = '';
  for (let i = 0; i < 8; i++) code += USER_CODE_LETTERS[randomInt(USER_CODE_LETTERS.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** A typed user code in canonical form (`bcdf ghjk` → `BCDF-GHJK`), or null when it cannot be one. */
export function normalizeUserCode(input: string): string | null {
  const letters = input.toUpperCase().replace(/[\s-]/g, '');
  if (letters.length !== 8) return null;
  for (const c of letters) if (!USER_CODE_LETTERS.includes(c)) return null;
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}
