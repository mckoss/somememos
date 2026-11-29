// Where note text lives (PLAN.md section 4, "Stored text and visible text" and
// "Working copies hold visible text").
//
// Two kinds of place, one interface for the engine:
//
// - A `NoteTextStore` holds each note's **stored form** (links by id) under
//   its note id. The web app's local database (`@somememos/sqlite-store`),
//   the server's git repository (one `<id>.md` file per note) and
//   `createMemoryTextStore` below are text stores. A content hash is
//   `contentHash(stored)`, so a rename never makes a linking note look changed.
// - A `WorkingFolder` is a plain folder of **visible** files, all rendered at
//   one names revision (the CLI's local mode, a clone, a remote working
//   folder). It is a `NoteTextStore` too: it reads a file back into the
//   stored form and renders the stored form into a file. The CLI implements
//   it over a `FileStore` (path-keyed file I/O; `createMemoryFileStore` is the
//   reference for tests).
//
// Content hashes are SHA-256 of the UTF-8 text, in hex, computed with Web
// Crypto (`crypto.subtle`, a global in Node and every browser), so this
// module stays isomorphic.

import type { Awaitable, NoteId } from './types.js';

// ---------------------------------------------------------------------------
// Hashes

const encoder = new TextEncoder();

/** The UTF-8 byte length of `text`. */
export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

/** SHA-256 of a string (as UTF-8) or of bytes, lower-case hex. */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  let hex = '';
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/** A note's content hash: SHA-256 of its UTF-8 text (the stored form), hex. */
export function contentHash(text: string): Promise<string> {
  return sha256Hex(text);
}

/** The fingerprint the indexer compares for an entry (see `TextEntry.fingerprint`). */
export function contentFingerprint(entry: {
  readonly size: number;
  readonly mtime: number;
  readonly hash?: string;
  readonly fingerprint?: string;
}): string {
  return entry.fingerprint ?? `${entry.size}:${entry.mtime}:${entry.hash ?? ''}`;
}

// ---------------------------------------------------------------------------
// Text by note id (stored form)

/** One note's text, as `NoteTextStore.list` and `stat` describe it. */
export interface TextEntry {
  readonly id: NoteId;
  /** Size in bytes of the UTF-8 text as held (the stored form; for a working folder, the file). */
  readonly size: number;
  /** Modification time, whole Unix seconds. */
  readonly mtime: number;
  /**
   * `contentHash` of the stored form, when the store knows it without
   * reading the text (a table that stores it; a working folder whose file is
   * unchanged since it last read it back). The indexer then trusts it.
   */
  readonly hash?: string;
  /**
   * An opaque token that changes whenever the text may have changed. The
   * indexer skips reading a note whose fingerprint equals the last pass's.
   * Default `${size}:${mtime}:${hash ?? ''}` (`contentFingerprint`).
   */
  readonly fingerprint?: string;
}

export interface TextWriteOptions {
  /** The modification time to record, whole Unix seconds. Default: the store's clock. */
  readonly mtime?: number;
}

/**
 * Note text in stored form, by note id. Every method may return a promise;
 * callers always `await`. There is no rename: a rename changes a name, never
 * the text or its key.
 */
export interface NoteTextStore {
  /** Every note with text, in any order. */
  list(): Awaitable<TextEntry[]>;
  /** One note's entry, or undefined when it has no text. */
  stat(id: NoteId): Awaitable<TextEntry | undefined>;
  /** The note's stored form, or undefined when it has no text. */
  read(id: NoteId): Awaitable<string | undefined>;
  /** Creates or replaces the note's text (the stored form). Returns its new entry. */
  write(id: NoteId, stored: string, options?: TextWriteOptions): Awaitable<TextEntry>;
  /** Deletes the note's text. Returns false when there was none. */
  remove(id: NoteId): Awaitable<boolean>;
}

/** The memory text store, plus a synchronous view of its texts for tests. */
export interface MemoryTextStore extends NoteTextStore {
  /** Note id to stored text, sorted by id. */
  snapshot(): Record<NoteId, string>;
}

export interface MemoryStoreOptions {
  /** The clock for writes without an mtime, whole Unix seconds. Default: the system clock. */
  readonly now?: () => number;
}

interface MemoryText {
  text: string;
  size: number;
  mtime: number;
  hash: string;
}

/**
 * An in-memory `NoteTextStore`. Entries carry their hash, so the indexer
 * never re-hashes unchanged text. Ids are not checked: the engine only ever
 * writes note ids.
 */
export function createMemoryTextStore(options: MemoryStoreOptions = {}): MemoryTextStore {
  const texts = new Map<NoteId, MemoryText>();
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000));
  const entry = (id: NoteId, t: MemoryText): TextEntry => ({
    id,
    size: t.size,
    mtime: t.mtime,
    hash: t.hash,
  });
  return {
    list: () => [...texts].map(([id, t]) => entry(id, t)),
    stat(id) {
      const t = texts.get(id);
      return t ? entry(id, t) : undefined;
    },
    read: (id) => texts.get(id)?.text,
    async write(id, text, writeOptions) {
      if (typeof id !== 'string' || id === '') throw new RangeError('id must be non-empty');
      const t: MemoryText = {
        text,
        size: utf8Length(text),
        mtime: writeOptions?.mtime ?? clock(),
        hash: await contentHash(text),
      };
      texts.set(id, t);
      return entry(id, t);
    },
    remove: (id) => texts.delete(id),
    snapshot() {
      const out: Record<NoteId, string> = {};
      for (const id of [...texts.keys()].sort()) out[id] = (texts.get(id) as MemoryText).text;
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Files by path (the I/O under a working folder)

/** One file, as `FileStore.list` and `stat` describe it. */
export interface FileEntry {
  /** Brain-relative, `/` separators, no leading `/`. */
  readonly path: string;
  /** Size in bytes. */
  readonly size: number;
  /** Modification time, whole Unix seconds. */
  readonly mtime: number;
  /** `contentHash` of the file's text, when known without reading it. */
  readonly hash?: string;
  /** As `TextEntry.fingerprint` (the file system uses size and nanosecond mtime). */
  readonly fingerprint?: string;
}

/**
 * Plain files by brain-relative path: what a working folder is made of. Paths
 * are compared exactly (no case folding). The CLI implements it over the file
 * system (its old content store, keyed by path); `createMemoryFileStore` is
 * the reference for tests.
 */
export interface FileStore {
  /** Every file, in any order. May include files that are not markdown (attachments). */
  list(): Awaitable<FileEntry[]>;
  stat(path: string): Awaitable<FileEntry | undefined>;
  read(path: string): Awaitable<string | undefined>;
  /** Creates or replaces the file (creating folders as needed). */
  write(path: string, text: string, options?: TextWriteOptions): Awaitable<FileEntry>;
  /** Deletes the file. Returns false when there was none. */
  remove(path: string): Awaitable<boolean>;
  /**
   * Moves the file, keeping its text and mtime. Throws a RangeError when
   * `from` does not exist or `to` already does (except when the two differ
   * only in case, on a file system that folds case).
   */
  rename(from: string, to: string): Awaitable<void>;
}

/** The memory file store, plus a synchronous view of its files for tests. */
export interface MemoryFileStore extends FileStore {
  /** Path to text, sorted by path. */
  snapshot(): Record<string, string>;
}

/** An in-memory `FileStore`. Seed it with `await files.write(...)`. */
export function createMemoryFileStore(options: MemoryStoreOptions = {}): MemoryFileStore {
  const files = new Map<string, MemoryText>();
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000));
  const entry = (path: string, f: MemoryText): FileEntry => ({
    path,
    size: f.size,
    mtime: f.mtime,
    hash: f.hash,
  });
  return {
    list: () => [...files].map(([path, f]) => entry(path, f)),
    stat(path) {
      const f = files.get(path);
      return f ? entry(path, f) : undefined;
    },
    read: (path) => files.get(path)?.text,
    async write(path, text, writeOptions) {
      if (typeof path !== 'string' || path === '') throw new RangeError('path must be non-empty');
      const f: MemoryText = {
        text,
        size: utf8Length(text),
        mtime: writeOptions?.mtime ?? clock(),
        hash: await contentHash(text),
      };
      files.set(path, f);
      return entry(path, f);
    },
    remove: (path) => files.delete(path),
    rename(from, to) {
      const f = files.get(from);
      if (!f) throw new RangeError(`no such file: ${from}`);
      if (files.has(to)) throw new RangeError(`already exists: ${to}`);
      files.delete(from);
      files.set(to, f);
    },
    snapshot() {
      const out: Record<string, string> = {};
      for (const path of [...files.keys()].sort()) out[path] = (files.get(path) as MemoryText).text;
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Working folders (visible text at one names revision)

/** Durable meta key (the sidecar, `Stores.meta`) of a working folder's names revision. */
export const META_WORKING_REVISION = 'names.workingRevision';
/** Durable meta key of an unfinished respell (`RespellJournal`, as JSON). */
export const META_RESPELL_JOURNAL = 'names.respellJournal';

/**
 * What a working folder writes, before touching the first file, when it
 * respells from one names revision to another (PLAN.md section 4: "a journal
 * written before the first file lets an interrupted respell finish on the
 * next start"). Stored as JSON under `META_RESPELL_JOURNAL`; deleted when the
 * respell is done, in the same step that records `to`.
 */
export interface RespellJournal {
  readonly from: number;
  readonly to: number;
  /** Notes whose files are still to be rewritten or moved. */
  readonly remaining: readonly NoteId[];
  /**
   * What happens to each note's file, written before the first file is
   * touched (and once more when the destinations are chosen). A journal
   * without one (an older version) resumes by reading files where they are.
   */
  readonly plan?: Readonly<Record<NoteId, RespellPlanEntry>>;
}

/**
 * One note's file in a respell. Every step can be told from the files: a
 * file at `temp` (unique to the note) is between its moves; one whose text
 * hashes to `was` is not rewritten yet, to `now` rewritten already, to
 * anything else edited meanwhile (then left as it is).
 */
export interface RespellPlanEntry {
  /** Its path at the old revision. */
  readonly from: string;
  /** Its path at the new one; null when the note is no longer placed. */
  readonly to: string | null;
  /** Where it waits between the two moves. */
  readonly temp: string;
  /** `contentHash` of its text before the respell, and after it. */
  readonly was: string;
  readonly now: string;
  /** True when it was untouched since its stored hash was recorded. */
  readonly unmodified: boolean;
  /** Where it goes: its new path, or back to the old one when the new is taken (blocked). Set once every moving file is at its temporary name. */
  dest?: 'new' | 'old';
}

/** Files and notes that do not match, reported and never guessed at. */
export interface WorkingScan {
  /**
   * Markdown files no placed note names at the recorded revision: a new
   * file, or one renamed or copied with another tool. A new file is picked
   * up as a new note automatically unless a known file is missing at the
   * same time (PLAN.md section 4), in which case both are only reported.
   */
  readonly unknown: readonly string[];
  /** Placed notes whose file is gone (deleted or renamed with another tool), with the path expected. */
  readonly missing: readonly { readonly id: NoteId; readonly path: string }[];
}

/** What a respell did (`WorkingFolder.respell`). */
export interface RespellReport {
  readonly from: number;
  readonly to: number;
  /** Notes whose file had link targets rewritten (only links that would now point elsewhere or nowhere). */
  readonly rewritten: readonly NoteId[];
  /** Notes whose file moved because the note, or a folder holding it, was renamed or moved. */
  readonly moved: readonly { readonly id: NoteId; readonly from: string; readonly to: string }[];
  /**
   * Notes that are no longer placed at `to` (deleted elsewhere): an
   * unmodified file is removed; a modified one is left where it is and
   * listed here, so nothing is lost.
   */
  readonly kept: readonly { readonly id: NoteId; readonly path: string }[];
  /** Files that could not move because another file is in the way; they stay at the old path. */
  readonly blocked: readonly { readonly id: NoteId; readonly from: string; readonly to: string }[];
}

/**
 * A plain folder of visible files that the engine uses as its text store
 * (PLAN.md section 4, "Working copies hold visible text"). Every file is
 * rendered at one names revision, `revision()`, which the sidecar records
 * (`META_WORKING_REVISION`). The CLI implements it over a `FileStore`, the
 * name table (`NameStore` revisions for local mode and a clone; a cached
 * `names.json` for a remote working folder) and its own meta.
 *
 * As a `NoteTextStore`:
 * - `list()` maps each file to a note through the table at `revision()`;
 *   unknown files are left out (see `scan`). `hash` is the stored form's
 *   hash, cached by fingerprint so an untouched file is never read back.
 * - `read(id)` reads the file at the note's path at `revision()` and reads it
 *   back (`names.readBack`) against the table at `revision()`. Reading back
 *   may name dangling targets that do not exist yet; the engine creates them
 *   when it saves (the records come from its own `readBack`, not from here).
 * - `write(id, stored)` renders `stored` (`names.render`) at `revision()` and
 *   writes it at the note's path, recording the new fingerprint with
 *   `contentHash(stored)`. Callers respell to the current names first.
 * - `remove(id)` deletes the note's file.
 *
 * A file is "modified" when its stored form differs from the recorded hash;
 * respelling a link is therefore never a change, and a respelled file's new
 * mtime never dates an edit.
 */
export interface WorkingFolder extends NoteTextStore {
  /** The names revision every file is rendered at. */
  revision(): Awaitable<number>;
  /** The path of the note's file at `revision()`, or null when the note is not placed there. */
  pathOf(id: NoteId): Awaitable<string | null>;
  /** Unknown files and missing notes (`WorkingScan`). Changes nothing. */
  scan(): Awaitable<WorkingScan>;
  /** A file's visible text by path, known or not (to commit an unknown file as a new note). */
  readFile(path: string): Awaitable<string | undefined>;
  /**
   * Brings every file from `revision()` to revision `to` and records `to`:
   * each file is read back at the old revision and respelled for the new one
   * (`names.respell`; files with uncommitted edits included), moved when its
   * note's path changed, and its new fingerprint recorded with its unchanged
   * stored hash in the same step. Writes a `RespellJournal` before the first
   * file and deletes it when done. Not an edit: no event is logged.
   */
  respell(to: number): Awaitable<RespellReport>;
  /**
   * Finishes a respell a crash interrupted, from its journal: each remaining
   * file is read back at `from` if it still renders as it did there, else at
   * `to` (reading back is the same under the right table, so this is safe to
   * repeat). Null when there was no journal. Hosts call it on open.
   */
  resume(): Awaitable<RespellReport | null>;
}
