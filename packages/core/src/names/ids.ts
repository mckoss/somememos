// Permanent object ids: `n_` (note), `f_` (folder) or `l_` (link) plus 16
// base-32 characters. Made by the client that creates the object, never
// changed and never reused.

import { sha256Sync } from './sha256.js';

/** The kinds of object in the name table. */
export type ObjectKind = 'note' | 'folder' | 'link';

/** The root folder. It has no name record: it always exists and cannot be renamed, moved or deleted. */
export const ROOT_FOLDER_ID = 'f_root';

/**
 * The id alphabet: Crockford's base 32 in lower case (digits and letters
 * without i, l, o and u), so ids are case-safe and hard to misread.
 */
export const ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** Characters after the prefix. 16 base-32 characters hold 80 random bits. */
export const ID_LENGTH = 16;

const PREFIX: Record<ObjectKind, string> = { note: 'n_', folder: 'f_', link: 'l_' };

const ID = /^([nfl])_[0-9a-hjkmnp-tv-z]{16}$/;

/** Fills `bytes` with random values, as `crypto.getRandomValues` does. */
export type RandomSource = (bytes: Uint8Array<ArrayBuffer>) => void;

/** Web Crypto's random source (Node and browsers alike). */
export const cryptoRandom: RandomSource = (bytes) => {
  globalThis.crypto.getRandomValues(bytes);
};

/** Makes a new id for an object of `kind`. `random` defaults to Web Crypto. */
export function generateId(kind: ObjectKind, random: RandomSource = cryptoRandom): string {
  const bytes = new Uint8Array(10); // 80 bits, exactly 16 characters
  random(bytes);
  let out = PREFIX[kind];
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ID_ALPHABET[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return out;
}

/**
 * A deterministic id for an object of `kind`, derived from `seed`: the first
 * 80 bits of SHA-256 of the seed, in the id alphabet. The same seed always
 * gives the same id, so a conversion or an import that runs twice, or on two
 * replicas holding the same data, makes the same ids. Seeds should carry a
 * prefix naming their purpose (`somememos-v1\0<path>`) so that two purposes
 * never share an id.
 */
export function derivedId(kind: ObjectKind, seed: string): string {
  const digest = sha256Sync(seed);
  return generateId(kind, (bytes) => bytes.set(digest.subarray(0, bytes.length)));
}

/** Makes ids of one kind. */
export type IdGenerator = (kind: ObjectKind) => string;

/** An id generator over `random` (Web Crypto by default). */
export function idGenerator(random: RandomSource = cryptoRandom): IdGenerator {
  return (kind) => generateId(kind, random);
}

/**
 * A deterministic random source for tests: a small xorshift generator seeded
 * with `seed`. Never use it for real ids.
 */
export function seededRandom(seed: number): RandomSource {
  let state = seed >>> 0 || 0x9e3779b9;
  return (bytes) => {
    for (let i = 0; i < bytes.length; i++) {
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      bytes[i] = state & 0xff;
    }
  };
}

/** The kind an id names, or null when it is not a well-formed id. `f_root` is a folder. */
export function idKind(id: string): ObjectKind | null {
  if (id === ROOT_FOLDER_ID) return 'folder';
  const m = ID.exec(id);
  if (!m) return null;
  return m[1] === 'n' ? 'note' : m[1] === 'f' ? 'folder' : 'link';
}

/** True for a well-formed id of any kind (including `f_root`). */
export function isObjectId(id: string): boolean {
  return idKind(id) !== null;
}

/** True for a well-formed note id. */
export function isNoteId(id: string): boolean {
  return idKind(id) === 'note';
}

/** True for a well-formed folder id, including `f_root`. */
export function isFolderId(id: string): boolean {
  return idKind(id) === 'folder';
}

/** True for a well-formed link id. */
export function isLinkId(id: string): boolean {
  return idKind(id) === 'link';
}
