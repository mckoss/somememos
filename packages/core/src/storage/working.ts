// A working folder over plain files (`WorkingFolder`, ./content.ts): visible
// text at one names revision, read back to the stored form and rendered from
// it. Isomorphic: the files come through a `FileStore` (the file system in
// the CLI, `createMemoryFileStore` in tests), the names from the stored
// names-revision history (`NameStore`), and the bookkeeping goes to durable
// meta beside the event log:
//
// - `names.workingRevision` (`META_WORKING_REVISION`): the revision every file
//   is rendered at. 0 for a folder never recorded (every file is then unknown
//   until it is adopted).
// - `names.workingHashes`: note id → the fingerprint of its file and the
//   stored form's hash at that fingerprint, so an untouched file is never
//   read back (`TextEntry.hash`). Recorded when this folder writes a file and
//   when it respells one, in the same step (a respelled file is never
//   "modified").
// - `names.respellJournal` (`META_RESPELL_JOURNAL`): an unfinished respell.
//
// Files are matched to notes by exact path at the recorded revision. A file
// no note names is unknown; a placed note whose file is gone is missing. Both
// are reported (`scan`), never guessed at.

import { isMarkdownPath } from '../markdown/paths.js';
import { derivedId } from '../names/ids.js';
import type { NameTable } from '../names/table.js';
import { readBack, render, respell as respellText, withoutAliases } from '../names/text.js';
import {
  META_RESPELL_JOURNAL,
  META_WORKING_REVISION,
  contentFingerprint,
  contentHash,
  type FileEntry,
  type FileStore,
  type RespellJournal,
  type RespellReport,
  type TextEntry,
  type WorkingFolder,
  type WorkingScan,
} from './content.js';
import { namesAt } from './names.js';
import type { MetaStore, NameStore, NoteId } from './types.js';

/** Durable meta key of a working folder's stored-hash cache (see the top of this file). */
export const META_WORKING_HASHES = 'names.workingHashes';

export interface WorkingFolderOptions {
  /** The plain files. */
  readonly files: FileStore;
  /** The names-revision history (`Stores.names`). */
  readonly names: NameStore;
  /** Durable meta (`Stores.meta`). */
  readonly meta: MetaStore;
}

interface Cached {
  readonly fp: string;
  readonly hash: string;
}

function parseHashes(text: string | undefined): Record<NoteId, Cached> {
  if (text === undefined) return {};
  try {
    const value = JSON.parse(text) as unknown;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: Record<NoteId, Cached> = {};
    for (const [id, c] of Object.entries(value as Record<string, unknown>)) {
      const { fp, hash } = (c ?? {}) as { fp?: unknown; hash?: unknown };
      if (typeof fp === 'string' && typeof hash === 'string') out[id] = { fp, hash };
    }
    return out;
  } catch {
    return {};
  }
}

/** A deterministic id for a dangling target a file names before the engine created it. */
const placeholderId = (key: string) => derivedId('note', `somememos-working\0${key}`);

/** Creates a `WorkingFolder` over `files` (see the top of this file). */
export function createWorkingFolder(options: WorkingFolderOptions): WorkingFolder {
  const { files, names, meta } = options;
  const tables = new Map<number, NameTable>();

  const revision = async (): Promise<number> => {
    const value = await meta.get(META_WORKING_REVISION);
    const n = value === undefined ? 0 : Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  };
  const tableAt = async (rev: number): Promise<NameTable> => {
    let t = tables.get(rev);
    if (!t) {
      t = await namesAt(names, rev);
      if (tables.size > 8) tables.clear();
      tables.set(rev, t);
    }
    return t;
  };
  const current = async () => {
    const rev = await revision();
    return { rev, table: await tableAt(rev) };
  };
  const readHashes = async () => parseHashes(await meta.get(META_WORKING_HASHES));
  const writeHashes = (hashes: Record<NoteId, Cached>) =>
    meta.set(META_WORKING_HASHES, JSON.stringify(hashes));

  /** The path of a placed note (not a link) at `table`. */
  const notePath = (table: NameTable, id: NoteId): string | null => {
    const e = table.get(id);
    if (!e || e.id !== id || e.object !== 'note' || e.parent === null) return null;
    return table.path(id);
  };

  const entryOf = (id: NoteId, f: FileEntry, hashes: Record<NoteId, Cached>): TextEntry => {
    const fp = contentFingerprint(f);
    const cached = hashes[id];
    return {
      id,
      size: f.size,
      mtime: f.mtime,
      fingerprint: fp,
      ...(cached && cached.fp === fp ? { hash: cached.hash } : {}),
    };
  };

  const folder: WorkingFolder = {
    revision,

    async pathOf(id) {
      return notePath((await current()).table, id);
    },

    async list() {
      const { table } = await current();
      const hashes = await readHashes();
      const out: TextEntry[] = [];
      for (const f of await files.list()) {
        if (!isMarkdownPath(f.path)) continue;
        const id = table.lookup(f.path);
        if (id === undefined || notePath(table, id) !== f.path) continue;
        out.push(entryOf(id, f, hashes));
      }
      return out;
    },

    async stat(id) {
      const { table } = await current();
      const path = notePath(table, id);
      if (path === null) return undefined;
      const f = await files.stat(path);
      return f ? entryOf(id, f, await readHashes()) : undefined;
    },

    async read(id) {
      const { table } = await current();
      const path = notePath(table, id);
      if (path === null) return undefined;
      const visible = await files.read(path);
      if (visible === undefined) return undefined;
      return readBack(visible, table, id, { danglingId: placeholderId }).text;
    },

    async write(id, stored, writeOptions) {
      const { table } = await current();
      const path = notePath(table, id);
      if (path === null) {
        throw new RangeError('the note is not placed at the working folder’s names revision');
      }
      const entry = await files.write(path, render(stored, table), writeOptions);
      const hashes = await readHashes();
      // The file reads back to the stored form, except that a link to an
      // alias reads back as its survivor: record what reading it back gives.
      hashes[id] = {
        fp: contentFingerprint(entry),
        hash: await contentHash(withoutAliases(stored, table)),
      };
      await writeHashes(hashes);
      return entryOf(id, entry, hashes);
    },

    async remove(id) {
      const { table } = await current();
      const path = notePath(table, id);
      if (path === null) return false;
      const removed = await files.remove(path);
      const hashes = await readHashes();
      if (hashes[id]) {
        delete hashes[id];
        await writeHashes(hashes);
      }
      return removed;
    },

    async scan(): Promise<WorkingScan> {
      const { table } = await current();
      const known = new Set<string>();
      for (const e of [...table.notes(), ...table.links()]) {
        const path = table.path(e.id);
        if (path !== null) known.add(path);
      }
      const present = new Set<string>();
      const unknown: string[] = [];
      for (const f of await files.list()) {
        present.add(f.path);
        if (isMarkdownPath(f.path) && !known.has(f.path)) unknown.push(f.path);
      }
      const missing: { id: NoteId; path: string }[] = [];
      for (const n of table.notes()) {
        const path = table.path(n.id);
        if (path !== null && !present.has(path)) missing.push({ id: n.id, path });
      }
      unknown.sort();
      missing.sort((a, b) => (a.path < b.path ? -1 : 1));
      return { unknown, missing };
    },

    readFile: (path) => files.read(path),

    async respell(to) {
      const from = await revision();
      const report = await respellBetween(from, to, null);
      return report;
    },

    async resume() {
      const text = await meta.get(META_RESPELL_JOURNAL);
      if (text === undefined) return null;
      let journal: RespellJournal;
      try {
        journal = JSON.parse(text) as RespellJournal;
      } catch {
        await meta.delete(META_RESPELL_JOURNAL);
        return null;
      }
      return respellBetween(journal.from, journal.to, new Set(journal.remaining));
    },
  };

  /**
   * Brings the files rendered at `from` to `to`. With `only`, just those
   * notes (resuming a journal: a file already respelled reads back at `to`
   * to its cached hash, and is left alone).
   */
  async function respellBetween(
    from: number,
    to: number,
    only: Set<NoteId> | null,
  ): Promise<RespellReport> {
    const report = {
      from,
      to,
      rewritten: [] as NoteId[],
      moved: [] as { id: NoteId; from: string; to: string }[],
      kept: [] as { id: NoteId; path: string }[],
      blocked: [] as { id: NoteId; from: string; to: string }[],
    };
    if (from === to && only === null) return report;
    const before = await tableAt(from);
    const after = await tableAt(to);
    // A merge since `from`: a link to the merged id reads back as its
    // survivor now, so an untouched file's stored form (what it reads back
    // to) may have changed with it.
    const merged = after.aliases().some((a) => !before.isAlias(a.id));
    const ids = new Set<NoteId>();
    for (const e of before.notes()) ids.add(e.id);
    for (const e of after.notes()) ids.add(e.id);
    const todo = [...ids].filter((id) => only === null || only.has(id)).sort();
    const journal: RespellJournal = { from, to, remaining: todo };
    await meta.set(META_RESPELL_JOURNAL, JSON.stringify(journal));
    const hashes = await readHashes();

    interface Step {
      id: NoteId;
      path: string;
      newPath: string;
      text: string;
      mtime: number;
      unmodified: boolean;
      atNew: boolean;
    }
    const steps: Step[] = [];
    for (const id of todo) {
      const oldPath = notePath(before, id);
      const newPath = notePath(after, id);
      // When resuming, the file may already be at its new path.
      let path = oldPath;
      let atNew = false;
      if (only !== null && newPath !== null && (await files.stat(newPath))) {
        path = newPath;
        atNew = oldPath !== newPath;
      }
      if (path === null) continue;
      const stat = await files.stat(path);
      if (!stat) continue;
      const text = (await files.read(path)) as string;
      const cached = hashes[id];
      const unmodified = cached !== undefined && cached.fp === contentFingerprint(stat);
      if (newPath === null) {
        if (unmodified) {
          await files.remove(path);
          delete hashes[id];
        } else {
          report.kept.push({ id, path });
        }
        continue;
      }
      steps.push({ id, path, newPath, text, mtime: stat.mtime, unmodified, atNew });
    }
    // Moves go through a temporary name first, so that two files trading
    // names (or a chain of renames) never block each other.
    const moving = steps.filter((st) => st.path !== st.newPath);
    const temp = (st: Step) => `${st.path}.respell-${st.id}`;
    for (const st of moving) await files.rename(st.path, temp(st));
    for (const st of steps) {
      let finalPath = st.path;
      if (st.path !== st.newPath) {
        if (await files.stat(st.newPath)) {
          report.blocked.push({ id: st.id, from: st.path, to: st.newPath });
          await files.rename(temp(st), st.path);
        } else {
          await files.rename(temp(st), st.newPath);
          report.moved.push({ id: st.id, from: st.path, to: st.newPath });
          finalPath = st.newPath;
        }
      }
      // A file at its new path was already respelled: it reads back the same at `to`.
      const r = st.atNew
        ? { text: st.text, changed: false }
        : respellText(st.text, before, after, st.id);
      let fp = contentFingerprint((await files.stat(finalPath)) as FileEntry);
      if (r.changed) {
        const entry = await files.write(finalPath, r.text, { mtime: st.mtime });
        fp = contentFingerprint(entry);
        report.rewritten.push(st.id);
      }
      const cached = hashes[st.id];
      if (st.unmodified && cached) {
        let hash = cached.hash;
        if (merged) {
          const text = r.changed ? r.text : st.text;
          hash = await contentHash(
            readBack(text, after, st.id, { danglingId: placeholderId }).text,
          );
        }
        hashes[st.id] = { fp, hash };
      } else delete hashes[st.id];
    }
    await writeHashes(hashes);
    await meta.set(META_WORKING_REVISION, String(to));
    await meta.delete(META_RESPELL_JOURNAL);
    return report;
  }

  return folder;
}

/** True when `text` is a `WorkingFolder` (a plain folder of visible files), not a store of stored text. */
export function isWorkingFolder(text: unknown): text is WorkingFolder {
  return (
    typeof text === 'object' &&
    text !== null &&
    typeof (text as WorkingFolder).respell === 'function' &&
    typeof (text as WorkingFolder).scan === 'function' &&
    typeof (text as WorkingFolder).revision === 'function'
  );
}
