// The sync protocol, version 2 (PLAN.md section 7, "Sync protocol, version 2
// (ids and names)"): the request and response shapes of
// `POST /api/brains/{brain}/sync`, the limits both sides enforce, the
// protocol marker, and the path rules both sides share. Isomorphic: the
// server validates with it, and every offline copy (the web app, `somememos
// clone`) builds its requests with it through the engine
// (`Engine.prepareSync` / `Engine.applySync`).
//
// Everything here is plain JSON data; the schemas that check it are in
// ./schema.ts.

import { baseName, isMarkdownPath, normalizePath } from '../markdown/paths.js';
import type { FolderRolesConfig } from '../markdown/roles.js';
import type * as v from 'valibot';
import type {
  NamesResponseSchema,
  SyncChangeSchema,
  SyncEventSchema,
  SyncNameSchema,
  SyncNoteSchema,
  SyncOpResultSchema,
  SyncOpSchema,
  SyncRequestSchema,
  SyncResponseSchema,
} from './schema.js';

// ---------------------------------------------------------------------------
// The protocol version

/** The sync protocol this build speaks. Version 1 (by path, with rename edits) is gone. */
export const SYNC_PROTOCOL_VERSION = 2;

/**
 * The request header every client sends on every API request (sync, the
 * change set, the engine routes, `names`): `X-Somememos-Protocol: 2`. A
 * server answers a request without it, or with another version, with HTTP
 * 426 and `protocolProblem`'s message, before reading the body, so a version
 * 1 client is refused plainly and never half-understood.
 */
export const PROTOCOL_HEADER = 'X-Somememos-Protocol';

/** The error code a server answers a protocol mismatch with. */
export const PROTOCOL_MISMATCH = 'protocol-mismatch';

/**
 * Why a request's `PROTOCOL_HEADER` value (null or undefined when absent)
 * cannot be served, or null when it is version 2. Plain, for the person:
 * the message says to update somememos.
 */
export function protocolProblem(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === '') {
    return 'this server speaks sync protocol 2, and this client sent none (an older somememos): update somememos, then sync again';
  }
  if (value.trim() !== String(SYNC_PROTOCOL_VERSION)) {
    return `this server speaks sync protocol ${SYNC_PROTOCOL_VERSION}, not the one this client sent: update somememos and the server to the same release`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The shapes on the wire, inferred from their schemas (./schema.ts), which
// document each field.

/** An event as sync sends it: `storage.EventInput`. */
export type SyncEvent = v.InferOutput<typeof SyncEventSchema>;

/** A change record as sync sends it: `storage.ChangeInput`. */
export type SyncChange = v.InferOutput<typeof SyncChangeSchema>;

/** One op of a copy's queue (`SyncOpSchema`). */
export type SyncOp = v.InferOutput<typeof SyncOpSchema>;
export type SyncOpKind = SyncOp['op'];

/** `POST /api/brains/{brain}/sync` (`SyncRequestSchema`). */
export type SyncRequest = v.InferOutput<typeof SyncRequestSchema>;

/** One result per op (`SyncOpResultSchema`). */
export type SyncOpResult = v.InferOutput<typeof SyncOpResultSchema>;
export type SyncOpStatus = SyncOpResult['status'];

/** A name entry the server accepted (`SyncNameSchema`). */
export type SyncName = v.InferOutput<typeof SyncNameSchema>;

/** A note's text after the response's window (`SyncNoteSchema`). */
export type SyncNote = v.InferOutput<typeof SyncNoteSchema>;

/** The answer to a sync request (`SyncResponseSchema`). */
export type SyncResponse = v.InferOutput<typeof SyncResponseSchema>;

/** `GET /api/brains/{brain}/names?since=` (`NamesResponseSchema`). */
export type NamesResponse = v.InferOutput<typeof NamesResponseSchema>;

// ---------------------------------------------------------------------------
// Limits (the server refuses a request over them; `prepareSync` stays under them)

export const SYNC_LIMITS = Object.freeze({
  /** The largest note text, in UTF-8 bytes. */
  maxNoteBytes: 2 * 1024 * 1024,
  /** The largest request body, in bytes. */
  maxRequestBytes: 32 * 1024 * 1024,
  /** Ops (names, writes and deletes) per request. */
  maxOps: 2000,
  maxEvents: 20_000,
  maxChanges: 5000,
  /** The longest typed path (a move's target, a route parameter), in UTF-8 bytes. */
  maxPathBytes: 1024,
  /** The longest change message, in characters. */
  maxMessageLength: 20_000,
});

/**
 * Seconds an event or change record may be dated ahead of the receiver's
 * clock, for clocks that are slightly off. Both the server and every copy
 * accept the same skew, so an entry one side accepts the other does too.
 */
export const SYNC_CLOCK_SKEW = 300;

// ---------------------------------------------------------------------------
// Paths

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** The longest file or folder name in a syncable path, in UTF-8 bytes (common file systems' limit). */
export const MAX_SEGMENT_BYTES = 255;

/**
 * Why `path` cannot be synced, or null when it can. A syncable path is a
 * normalized brain-relative markdown path: no leading `/`, no empty, `.` or
 * `..` segment, no segment starting with `.` (dot folders such as `.git` and
 * `.somememos` are never content), no backslash or control character, no
 * lone surrogate, at
 * most `SYNC_LIMITS.maxPathBytes` bytes, ending in `.md`. Roles are checked
 * separately. The message never repeats the path.
 */
export function syncPathProblem(path: unknown): string | null {
  if (typeof path !== 'string' || path === '') return 'a path must be a non-empty string';
  const encoder = new TextEncoder();
  if (encoder.encode(path).length > SYNC_LIMITS.maxPathBytes) return 'the path is too long';
  // File systems refuse a longer file or folder name (and the server stores notes as files).
  if (path.split('/').some((s) => encoder.encode(s).length > MAX_SEGMENT_BYTES)) {
    return `a file or folder name in the path is longer than ${MAX_SEGMENT_BYTES} bytes`;
  }
  if (CONTROL.test(path) || path.includes('\\'))
    return 'the path has a control character or a backslash';
  // A lone surrogate has no UTF-8 form: the file would get another name.
  if (LONE_SURROGATE.test(path)) return 'the path is not valid Unicode';
  if (path.startsWith('/')) return 'the path must be relative to the brain';
  const segments = path.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    return 'the path must be normalized (no empty, "." or ".." segments)';
  }
  if (segments.some((s) => s.startsWith('.'))) return 'no path segment may start with "."';
  if (!isMarkdownPath(path)) return 'the path must end in .md';
  if (normalizePath(path) !== path) return 'the path must be normalized';
  if (path.normalize('NFC') !== path) return 'the path must be in Unicode NFC form';
  return null;
}

/** True when `syncPathProblem(path)` is null. */
export function isSyncablePath(path: string): boolean {
  return syncPathProblem(path) === null;
}

/**
 * Why `path` cannot be a folder's path (a move's target for a folder), or
 * null when it can: the rules of `syncPathProblem` except the `.md` ending,
 * and not the root (`''`). The message never repeats the path.
 */
export function folderPathProblem(path: unknown): string | null {
  if (typeof path !== 'string' || path === '') return 'a folder path must be a non-empty string';
  return syncPathProblem(`${path}/x.md`);
}

/**
 * The name a conflicting local version is kept under, beside the note
 * (PLAN.md section 4): `<name>.conflict-<client>-<date>` (a note's name has
 * no `.md`), with `-2`, `-3`, … added until `taken` says the name is free in
 * that folder. The client id is reduced to letters, digits, `.`, `_` and `-`.
 */
export function conflictName(
  name: string,
  client: string,
  date: string,
  taken: (candidate: string) => boolean,
): string {
  const who = client.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || 'client';
  const base = `${name}.conflict-${who}-${date}`;
  let candidate = base;
  for (let n = 2; taken(candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

/**
 * The path a conflicting local version is kept at (PLAN.md section 7):
 * `name.conflict-<client>-<date>.md` beside the note, with `-2`, `-3`, … added
 * until `taken` says the path is free. The client id is reduced to letters,
 * digits, `.`, `_` and `-`.
 */
export function conflictPath(
  path: string,
  client: string,
  date: string,
  taken: (candidate: string) => boolean,
): string {
  const stem = path.replace(/\.md$/i, '');
  const ext = path.slice(stem.length) || '.md';
  const who = client.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || 'client';
  const base = `${stem}.conflict-${who}-${date}`;
  let candidate = `${base}${ext}`;
  for (let n = 2; taken(candidate); n++) candidate = `${base}-${n}${ext}`;
  return candidate;
}

/**
 * The literal folder a role pattern starts with (`memos/` → `memos`,
 * `notes/**\/*.md` → `notes`, `*.md` → ``), or null when even its first
 * segment has a wildcard or placeholder.
 */
function patternFolder(pattern: string): string | null {
  const p = pattern.trim().replace(/^(?:\.\/|\/)+/, '');
  const segments = p.split('/');
  const literal: string[] = [];
  // Every segment but the last is a folder; stop at the first wildcard or placeholder.
  for (const segment of segments.slice(0, -1)) {
    if (/[*?{]/.test(segment) || segment === '') break;
    literal.push(segment);
  }
  if (literal.length === 0 && /[*?{]/.test(segments[0] ?? '') && segments.length > 1) return null;
  return literal.join('/');
}

/**
 * Where a conflicting local version is kept so that it syncs: the
 * `conflictPath` beside the note when `accepts` it (it has a role there, not
 * `excluded`, and is syncable), otherwise the same file name in the first
 * folder of a `memo` pattern that accepts it (then of a `blog` or `source`
 * pattern), otherwise the brain's root. A conflict copy of a dated entry in
 * a strictly patterned diary folder (`diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md`)
 * matches no pattern there, so it goes to the first memo folder. Falls back
 * to the path beside the note when nothing accepts one (it then stays on
 * this copy only, still never lost).
 */
export function conflictCopyPath(
  path: string,
  client: string,
  date: string,
  taken: (candidate: string) => boolean,
  accepts: (candidate: string) => boolean,
  roles: FolderRolesConfig,
): string {
  const beside = conflictPath(path, client, date, taken);
  if (accepts(beside)) return beside;
  const folders: string[] = [];
  for (const role of ['memo', 'blog', 'source'] as const) {
    for (const pattern of roles[role] ?? []) {
      const folder = patternFolder(pattern);
      if (folder !== null && !folders.includes(folder)) folders.push(folder);
    }
  }
  if (!folders.includes('')) folders.push('');
  const name = baseName(path);
  for (const folder of folders) {
    const candidate = conflictPath(folder === '' ? name : `${folder}/${name}`, client, date, taken);
    if (accepts(candidate)) return candidate;
  }
  return beside;
}

/**
 * A change record with its message cut to `SYNC_LIMITS.maxMessageLength`
 * UTF-16 code units (the server's check), ending in `…` when cut, and never
 * splitting a surrogate pair. Applied when a request is prepared, so an
 * over-long message never makes the server refuse the whole batch.
 */
export function truncateChangeMessage<C extends { readonly message: string | null }>(change: C): C {
  const max = SYNC_LIMITS.maxMessageLength;
  const message = change.message;
  if (typeof message !== 'string' || message.length <= max) return change;
  let cut = message.slice(0, max - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { ...change, message: `${cut}…` };
}
