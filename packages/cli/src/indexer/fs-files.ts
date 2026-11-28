// A `storage.FileStore` over a brain's directory: the plain files under the
// CLI's working folder (core's `storage.createWorkingFolder` reads them back
// to the stored form and renders into them). Lists markdown files only
// (./walk.ts: regular files, no symbolic links, no dot folders), with size
// and nanosecond mtime as the fingerprint, so an unchanged file is never read.

import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { markdown, type storage } from '@somememos/core';
import { SKIPPED_DIRS, type WalkedFile, fingerprint, statFile, walkMarkdown } from './walk.js';

function toEntry(file: WalkedFile): storage.FileEntry {
  return { path: file.path, size: file.size, mtime: file.mtime, fingerprint: fingerprint(file) };
}

/** The absolute path of a brain-relative path; throws for one that leaves the brain. */
export function insideBrain(root: string, path: string): string {
  const normalized = markdown.normalizePath(path);
  if (normalized === null || normalized === '' || normalized !== path || path.startsWith('/')) {
    throw new RangeError(`not a normalized brain-relative path: ${path}`);
  }
  return join(root, ...normalized.split('/'));
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR';
}

/** A file store over the files under `root`. Writes create folders as needed. */
export function createFsFileStore(root: string): storage.FileStore {
  const stat = (path: string): storage.FileEntry | undefined => {
    const file = statFile(insideBrain(root, path), path);
    return file ? toEntry(file) : undefined;
  };
  return {
    list: () => walkMarkdown(root).map(toEntry),
    stat,
    read(path) {
      const full = insideBrain(root, path);
      if (!statFile(full, path)) return undefined;
      try {
        return readFileSync(full, 'utf8');
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    },
    write(path, text, options) {
      const full = insideBrain(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text, 'utf8');
      if (options?.mtime !== undefined) utimesSync(full, options.mtime, options.mtime);
      const entry = stat(path);
      if (!entry) throw new Error(`wrote ${path} but cannot stat it`);
      return entry;
    },
    remove(path) {
      const full = insideBrain(root, path);
      if (!statFile(full, path)) return false;
      rmSync(full);
      return true;
    },
    rename(from, to) {
      const source = insideBrain(root, from);
      const target = insideBrain(root, to);
      if (!statFile(source, from)) throw new RangeError(`no such file: ${from}`);
      // On a file system that folds case, `to` may be `from` itself.
      const caseOnly = from.toLowerCase() === to.toLowerCase();
      if (!caseOnly && existsAny(target)) throw new RangeError(`already exists: ${to}`);
      mkdirSync(dirname(target), { recursive: true });
      renameSync(source, target);
    },
  };
}

/** True when anything (a file, a folder, a symbolic link, even a dangling one) is at `full`. */
export function existsAny(full: string): boolean {
  try {
    lstatSync(full);
    return true;
  } catch {
    return false;
  }
}

/** The respell's temporary name for a file being moved: `<path>.respell-<note id>` (core's `storage.createWorkingFolder`). */
const RESPELL_TEMP = /^(.*)\.respell-(n_[0-9a-z]+)$/;

/** A leftover respell temporary file: where it came from and whose it is. */
export interface RespellTemp {
  /** Brain-relative path of the temporary file. */
  readonly path: string;
  /** The path it was moved away from. */
  readonly from: string;
  readonly id: storage.NoteId;
}

/**
 * Every leftover `<path>.respell-<id>` file under `root` (a respell that a
 * crash interrupted between its two renames), sorted by path. Walks like
 * `walkMarkdown`, but lists these files whatever their extension.
 */
export function findRespellTemps(root: string): RespellTemp[] {
  const found: RespellTemp[] = [];
  const visit = (dir: string, prefix: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        visit(join(dir, entry.name), rel);
        continue;
      }
      if (!entry.isFile()) continue;
      const m = RESPELL_TEMP.exec(rel);
      if (m) found.push({ path: rel, from: m[1] as string, id: m[2] as string });
    }
  };
  visit(root, '');
  return found.sort((a, b) => (a.path < b.path ? -1 : 1));
}
