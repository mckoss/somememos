// A remote working folder, version 2 (PLAN.md section 4, "Working copies hold
// visible text"; section 7, "Remote clients"): the notes this agent has read,
// at their paths, as visible text all rendered at one names revision (the
// server's mutation number, `namesRevision`), plus
// `.somememos/manifest.json` recording each note by its permanent id: its
// path, its base (the hash of the stored form it had when fetched), and the
// file's fingerprint then, so an untouched file is never re-read. The name
// table comes from `.somememos/names.json` (./names.ts).
//
// - Edited: a manifest note whose file, read back to the stored form against
//   the names at `namesRevision`, hashes differently from its base. A file
//   whose links were only respelled is therefore not edited.
// - New: a `.md` file the manifest does not name (not a `*.server.md` copy,
//   not in a dot folder). When the path names a note on the server that this
//   folder never fetched, `id` says which.
// - Missing: a manifest note whose file is gone. Never a delete: deletes are
//   explicit (`somememos rm`). A missing note and a new file at once may be a
//   rename done with another tool: both are reported, and nothing is sent
//   for either until `mv`, `rm` or `commit <file>` says which it was.
//
// When names change (a rename here or on the server), `respell` rewrites the
// link targets in every file from the old revision to the new one, moves
// files whose note moved, and keeps each untouched file untouched.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { markdown, names, type storage, sync } from '@somememos/core';
import { CommandError } from '../brain/output.js';
import { fingerprint, statFile, walkMarkdown } from '../indexer/walk.js';
import { SIDECAR_DIR } from '../store/open.js';
import { MANIFEST_FILE, writeJsonFile } from './config.js';
import { LockTimeoutError, withFileLock } from './lock.js';
import { type NamesCache, readNamesCache } from './names.js';

type NoteId = storage.NoteId;

export interface ManifestEntry {
  /** The note's path at the manifest's `namesRevision`. */
  readonly path: string;
  /** The stored-form hash the note had when fetched or last committed ('' for none: a note made here). */
  readonly base: string;
  /** `size:mtimeNs` of the file right after it was written, committed or respelled. */
  readonly fingerprint: string | null;
  /**
   * Set after a commit was refused as stale: the server's hash then. Once
   * the `.server.md` copy is merged and deleted, the next commit uses it as
   * the base.
   */
  readonly conflict?: string;
}

export interface Manifest {
  readonly version: 2;
  readonly server: string;
  readonly brainId: string;
  /** The names revision (server mutation number) every file is rendered at. */
  readonly namesRevision: number;
  /** By note id. */
  readonly notes: Record<NoteId, ManifestEntry>;
}

/** The suffix of the server's version saved beside a file whose commit was refused. */
export const SERVER_COPY_SUFFIX = '.server.md';

/** `memos/a.md` → `memos/a.server.md`. */
export function serverCopyPath(path: string): string {
  return `${path.slice(0, -'.md'.length)}${SERVER_COPY_SUFFIX}`;
}

export function isServerCopy(path: string): boolean {
  return path.toLowerCase().endsWith(SERVER_COPY_SUFFIX);
}

export type FileState =
  | {
      readonly kind: 'untouched';
      readonly id: NoteId;
      readonly path: string;
      readonly base: string;
    }
  | {
      readonly kind: 'edited';
      readonly id: NoteId;
      readonly path: string;
      readonly base: string;
      /** The hash of the file's stored form. */
      readonly hash: string;
      /** The file's visible text. */
      readonly text: string;
      readonly conflict?: string;
    }
  | {
      readonly kind: 'new';
      /** The note the path names on the server (never fetched here), or null for a new note. */
      readonly id: NoteId | null;
      readonly path: string;
      readonly hash: string;
      readonly text: string;
    }
  | { readonly kind: 'missing'; readonly id: NoteId; readonly path: string; readonly base: string };

/** What `respell` did. */
export interface FolderRespell {
  readonly from: number;
  readonly to: number;
  readonly rewritten: NoteId[];
  readonly moved: { id: NoteId; from: string; to: string }[];
  /** Notes no longer on the server whose file has edits: left where they are. */
  readonly kept: { id: NoteId; path: string }[];
  /** Untouched files of notes no longer on the server: removed. */
  readonly removed: string[];
  /** Files that could not move because another file is in the way. */
  readonly blocked: { id: NoteId; from: string; to: string }[];
}

export interface WorkFolder {
  readonly root: string;
  readonly manifestPath: string;
  read(): Manifest;
  /** Under a lock file: re-reads the manifest, applies `fn` to it, and writes it atomically. */
  update(
    fn: (notes: Record<NoteId, ManifestEntry>, manifest: { namesRevision: number }) => void,
  ): Manifest;
  /** The cached name table (`names.json`). */
  names(): NamesCache;
  /** The absolute path of a brain path in this folder (checked: it cannot leave the folder). */
  file(path: string): string;
  /** The file's text, or undefined. */
  readText(path: string): string | undefined;
  /** Writes a note's text byte for byte, creating folders; returns its fingerprint. */
  writeText(path: string, text: string): string | null;
  remove(path: string): void;
  fingerprintOf(path: string): string | null;
  /** The manifest note at `path`, if any. */
  entryAt(path: string, manifest?: Manifest): { id: NoteId; entry: ManifestEntry } | null;
  /** The stored-form hash of visible `text` for note `id` (or a new note at `path`), read back at the manifest's names revision. */
  storedHash(text: string, source: string, manifest?: Manifest): string;
  /** The state of one path. */
  stateOf(path: string, manifest?: Manifest): FileState | null;
  /** Every manifest note and every new `.md` file, with its state, sorted by path. */
  scan(manifest?: Manifest): FileState[];
  /** Brings every file to names revision `to` (the names cache must hold it). */
  respell(to: number): FolderRespell;
}

/** A brain path from the server or the user that is safe to write in a working folder. */
export function checkNotePath(path: string): string {
  const problem = sync.syncPathProblem(path);
  if (problem !== null) throw new CommandError(`${path}: ${problem}`);
  return path;
}

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** A deterministic id for a dangling target a file names that the server has not seen yet (as core's working folder). */
const placeholderId = (key: string) => names.derivedId('note', `somememos-working\0${key}`);

export function openWorkFolder(
  root: string,
  target: { server: string; brainId: string },
): WorkFolder {
  const manifestPath = join(root, SIDECAR_DIR, MANIFEST_FILE);
  const empty = (): Manifest => ({
    version: 2,
    server: target.server,
    brainId: target.brainId,
    namesRevision: 0,
    notes: {},
  });

  const read = (): Manifest => {
    let text: string;
    try {
      text = readFileSync(manifestPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty();
      throw error;
    }
    let value: Manifest | { version: 1 };
    try {
      value = JSON.parse(text) as Manifest;
    } catch {
      throw new CommandError(
        `${manifestPath} is not valid JSON; delete it to start the working folder afresh`,
      );
    }
    if ((value as { version?: unknown })?.version === 1) {
      throw new CommandError(
        `${root} is a working folder made by an older somememos (notes kept by path). Move any files you edited and did not commit somewhere else, delete ${manifestPath}, read the notes again, and copy your edits back in`,
      );
    }
    const v = value as Manifest;
    if (
      v?.version !== 2 ||
      typeof v.notes !== 'object' ||
      v.notes === null ||
      Array.isArray(v.notes) ||
      typeof v.namesRevision !== 'number'
    ) {
      throw new CommandError(`${manifestPath} is not a somememos manifest`);
    }
    if (v.server !== target.server || v.brainId !== target.brainId) {
      throw new CommandError(
        `${root} is a working folder for brain ${v.brainId} on ${v.server}, not ${target.brainId} on ${target.server}; use another folder (SOMEMEMOS_WORKDIR)`,
      );
    }
    return v;
  };

  const file = (path: string): string => {
    const normalized = markdown.normalizePath(path);
    if (normalized === null || normalized === '' || normalized !== path) {
      throw new CommandError(`${path} is not a brain-relative note path`);
    }
    return join(root, ...path.split('/'));
  };

  const fingerprintOf = (path: string): string | null => {
    const f = statFile(file(path), path);
    return f ? fingerprint(f) : null;
  };

  const readText = (path: string): string | undefined => {
    if (!statFile(file(path), path)) return undefined;
    try {
      return readFileSync(file(path), 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined;
      throw error;
    }
  };

  let cached: NamesCache | null = null;
  const namesCache = (): NamesCache => {
    cached ??= readNamesCache(root);
    return cached;
  };

  const storedHash = (text: string, source: string, manifest = read()): string => {
    const view = namesCache().at(manifest.namesRevision);
    return sha(readBack(text, view, source));
  };

  const entryAt = (path: string, manifest = read()) => {
    for (const [id, entry] of Object.entries(manifest.notes)) {
      if (entry.path === path) return { id, entry };
    }
    return null;
  };

  const stateOf = (path: string, manifest = read()): FileState | null => {
    const at = entryAt(path, manifest);
    const f = statFile(file(path), path);
    if (!at) {
      if (!f) return null;
      const text = readText(path) ?? '';
      const view = namesCache().at(manifest.namesRevision);
      const known = view.lookupNote(path) ?? null;
      return { kind: 'new', id: known, path, hash: sha(readBack(text, view, known ?? path)), text };
    }
    const { id, entry } = at;
    if (!f) return { kind: 'missing', id, path, base: entry.base };
    if (entry.fingerprint !== null && entry.fingerprint === fingerprint(f) && !entry.conflict) {
      return { kind: 'untouched', id, path, base: entry.base };
    }
    const text = readText(path) ?? '';
    const hash = storedHash(text, id, manifest);
    if (hash === entry.base && !entry.conflict)
      return { kind: 'untouched', id, path, base: entry.base };
    return {
      kind: 'edited',
      id,
      path,
      base: entry.base,
      hash,
      text,
      ...(entry.conflict ? { conflict: entry.conflict } : {}),
    };
  };

  const locked = <T>(fn: () => T): T => {
    mkdirSync(dirname(manifestPath), { recursive: true });
    try {
      return withFileLock(manifestPath, fn);
    } catch (error) {
      if (error instanceof LockTimeoutError) throw new CommandError(error.message);
      throw error;
    }
  };

  const folder: WorkFolder = {
    root,
    manifestPath,
    read,
    update(fn) {
      // Under a lock file, so two CLI processes in one folder never lose an update.
      return locked(() => {
        const current = read();
        const notes = { ...current.notes };
        const meta = { namesRevision: current.namesRevision };
        fn(notes, meta);
        const next: Manifest = {
          ...current,
          namesRevision: meta.namesRevision,
          notes: sortKeys(notes),
        };
        writeJsonFile(manifestPath, next);
        return next;
      });
    },
    names: () => {
      cached = null; // another process (or this one) may have extended it
      return namesCache();
    },
    file,
    readText,
    writeText(path, text) {
      const full = file(path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text, 'utf8');
      return fingerprintOf(path);
    },
    remove(path) {
      rmSync(file(path), { force: true });
    },
    fingerprintOf,
    entryAt,
    storedHash,
    stateOf,
    scan(manifest = read()) {
      const paths = new Set(Object.values(manifest.notes).map((e) => e.path));
      for (const f of walkMarkdown(root)) {
        if (!isServerCopy(f.path) && f.path.endsWith('.md')) paths.add(f.path);
      }
      const states: FileState[] = [];
      for (const path of [...paths].sort()) {
        const state = stateOf(path, manifest);
        if (state) states.push(state);
      }
      return states;
    },
    respell(to) {
      cached = null;
      return locked(() => respellLocked(to));
    },
  };

  function respellLocked(to: number): FolderRespell {
    const manifest = read();
    const from = manifest.namesRevision;
    const report: FolderRespell = {
      from,
      to,
      rewritten: [],
      moved: [],
      kept: [],
      removed: [],
      blocked: [],
    };
    if (from === to) return report;
    const cache = namesCache();
    const before = cache.at(from);
    const after = cache.at(to);
    const notes = { ...manifest.notes };
    interface Step {
      id: NoteId;
      path: string;
      newPath: string;
      text: string;
      mtime: Date;
      untouched: boolean;
      entry: ManifestEntry;
    }
    const steps: Step[] = [];
    for (const [id, entry] of Object.entries(manifest.notes)) {
      const newPath = notePath(after, id);
      const f = statFile(file(entry.path), entry.path);
      if (!f) {
        // Missing here: follow the name, so the report names the right path.
        if (newPath === null) delete notes[id];
        else notes[id] = { ...entry, path: newPath };
        continue;
      }
      const untouched = entry.fingerprint !== null && entry.fingerprint === fingerprint(f);
      if (newPath === null) {
        if (untouched && !entry.conflict) {
          rmSync(file(entry.path));
          delete notes[id];
          report.removed.push(entry.path);
        } else report.kept.push({ id, path: entry.path });
        continue;
      }
      const text = readFileSync(file(entry.path), 'utf8');
      steps.push({
        id,
        path: entry.path,
        newPath,
        text,
        mtime: new Date(Number(BigInt(f.mtimeNs) / 1_000_000n)),
        untouched,
        entry,
      });
    }
    // Moves go through a temporary name first, so that two files trading
    // names (or a chain of renames) never block each other.
    const temp = (st: Step) => `${file(st.path)}.respell-${st.id}`;
    const moving = steps.filter((st) => st.path !== st.newPath);
    for (const st of moving) renameSync(file(st.path), temp(st));
    for (const st of steps) {
      let finalPath = st.path;
      if (st.path !== st.newPath) {
        if (statFile(file(st.newPath), st.newPath)) {
          report.blocked.push({ id: st.id, from: st.path, to: st.newPath });
          renameSync(temp(st), file(st.path));
        } else {
          mkdirSync(dirname(file(st.newPath)), { recursive: true });
          renameSync(temp(st), file(st.newPath));
          report.moved.push({ id: st.id, from: st.path, to: st.newPath });
          finalPath = st.newPath;
        }
      }
      const r = names.respell(st.text, before, after, st.id);
      if (r.changed) {
        writeFileSync(file(finalPath), r.text, 'utf8');
        utimesSync(file(finalPath), st.mtime, st.mtime);
        report.rewritten.push(st.id);
      }
      notes[st.id] = {
        ...st.entry,
        path: finalPath,
        fingerprint: st.untouched
          ? fingerprintOf(finalPath)
          : st.entry.fingerprint === null
            ? null
            : 'respelled',
      };
    }
    writeJsonFile(manifestPath, { ...manifest, namesRevision: to, notes: sortKeys(notes) });
    return report;
  }

  return folder;
}

/** The path of a placed note (not a link) in `view`. */
function notePath(view: names.NameView, id: NoteId): string | null {
  const e = view.get(id);
  if (!e || e.id !== id || e.object !== 'note' || e.parent === null) return null;
  return view.path(id);
}

/** A file's stored form, read back at `view` (a dangling target the server has not seen gets a placeholder id). */
function readBack(text: string, view: names.NameView, source: string): string {
  return names.readBack(text, view, source, { danglingId: placeholderId }).text;
}

function sortKeys<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) out[key] = record[key] as T;
  return out;
}

/** The files a commit would send: edited and new ones. */
export function pendingFiles(states: readonly FileState[]) {
  return states.filter(
    (s): s is Extract<FileState, { kind: 'edited' | 'new' }> =>
      s.kind === 'edited' || s.kind === 'new',
  );
}
