// Note text on the server (PLAN.md section 4, "Working copies hold visible
// text": "the server's git repository … holds the stored form, one file per
// note id"). A brain repository's working tree holds:
//
// - `<note id>.md` for every note with text: its stored form (links by id),
//   byte for byte. Flat: a rename or move never touches a file;
// - `names.json` (./names-file.ts): the name table at that commit;
// - after a conversion from version 1, `v1-paths.json` (./convert.ts): the
//   path each note had in the commits made before ids.
//
// `createGitTextStore` is the engine's `NoteTextStore` over the working tree
// (the brain's lock is held). `snapshotTextStore` reads one recorded commit
// from git's object store, for the pure reads that take no lock.
// Git is the only copy of note text: pg-store's `content` table is not used.

import { lstatSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { names, type storage } from '@somememos/core';
import type { BrainRepo } from './git.js';

/** The file a note's text is stored in: `<id>.md`. */
export function noteFile(id: string): string {
  if (!names.isNoteId(id)) throw new RangeError('not a note id');
  return `${id}.md`;
}

/** The note id a repository file holds, or null for any other file. */
export function noteOfFile(path: string): string | null {
  if (!path.endsWith('.md') || path.includes('/')) return null;
  const id = path.slice(0, -3);
  return names.isNoteId(id) ? id : null;
}

interface Stat {
  readonly size: number;
  readonly mtimeNs: bigint;
}

function statOf(full: string): Stat | undefined {
  let s;
  try {
    s = lstatSync(full, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
  return s.isFile() ? { size: Number(s.size), mtimeNs: s.mtimeNs } : undefined;
}

function entryOf(id: string, s: Stat): storage.TextEntry {
  return {
    id,
    size: s.size,
    mtime: Number(s.mtimeNs / 1_000_000_000n),
    fingerprint: `${s.size}:${s.mtimeNs}`,
  };
}

/** The `NoteTextStore` over `root`, a brain repository's working tree. */
export function createGitTextStore(root: string): storage.NoteTextStore {
  const full = (id: string) => join(root, noteFile(id));
  const stat = (id: string): storage.TextEntry | undefined => {
    if (!names.isNoteId(id)) return undefined;
    const s = statOf(full(id));
    return s ? entryOf(id, s) : undefined;
  };
  return {
    list() {
      const found: storage.TextEntry[] = [];
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const id = noteOfFile(entry.name);
        if (id === null) continue;
        const s = statOf(join(root, entry.name));
        if (s) found.push(entryOf(id, s));
      }
      return found;
    },
    stat,
    read(id) {
      if (!names.isNoteId(id)) return undefined;
      try {
        return readFileSync(full(id), 'utf8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EISDIR') return undefined;
        throw error;
      }
    },
    write(id, stored, options) {
      if (typeof stored !== 'string') throw new TypeError('text must be a string');
      const file = full(id);
      writeFileSync(file, stored, 'utf8');
      if (options?.mtime !== undefined) utimesSync(file, options.mtime, options.mtime);
      const entry = stat(id);
      if (!entry) throw new Error('wrote a note but cannot stat it');
      return entry;
    },
    remove(id) {
      if (!names.isNoteId(id)) return false;
      const file = full(id);
      if (!statOf(file)) return false;
      rmSync(file);
      return true;
    },
  };
}

/** A pure read found it must write after all; it is re-run under the brain's lock. */
export class NeedsLockError extends Error {
  override name = 'NeedsLockError';
}

/**
 * A read-only `NoteTextStore` over the notes as `commit` stored them, from
 * git's object store (immutable, so safe without the brain's lock). Only
 * `read` is supported: anything else needs the working tree and throws
 * `NeedsLockError`. Texts are cached for the request.
 */
export function snapshotTextStore(repo: BrainRepo, commit: string): storage.NoteTextStore {
  const cache = new Map<string, string | undefined>();
  const refuse = (): never => {
    throw new NeedsLockError('this request needs the working tree');
  };
  return {
    list: refuse,
    stat: refuse,
    write: refuse,
    remove: refuse,
    async read(id: string): Promise<string | undefined> {
      if (!names.isNoteId(id)) return undefined;
      if (!cache.has(id)) {
        const [text] = await repo.readAt([{ commit, path: noteFile(id) }]);
        cache.set(id, text);
      }
      return cache.get(id);
    },
  };
}
