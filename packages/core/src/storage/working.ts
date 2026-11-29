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
  type RespellPlanEntry,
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
      return respellBetween(from, to, null, null);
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
      return journal.plan
        ? respellBetween(journal.from, journal.to, { ...journal.plan }, null)
        : respellBetween(journal.from, journal.to, null, new Set(journal.remaining));
    },
  };

  /**
   * Brings the files rendered at `from` to `to`, following `planned` (a
   * journal's plan, when resuming) or a new plan. Every step can be
   * repeated: where a file is, and whether its text was rewritten, is told
   * from the plan and the files themselves (see `RespellPlanEntry`), so an
   * interruption at any point, a swap of two names or a rotation included,
   * resumes to the same result.
   */
  async function respellBetween(
    from: number,
    to: number,
    planned: Record<NoteId, RespellPlanEntry> | null,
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
    if (from === to && planned === null && only === null) return report;
    const before = await tableAt(from);
    const after = await tableAt(to);
    const hashes = await readHashes();
    const merged = after.aliases().some((a) => !before.isAlias(a.id));

    // --- The plan: for every note, where its file was and is to go, and its
    // text before and after (by hash), written before the first file moves.
    let plan: Record<NoteId, RespellPlanEntry>;
    if (planned) {
      plan = planned;
    } else {
      plan = {};
      const ids = new Set<NoteId>();
      for (const e of before.notes()) ids.add(e.id);
      for (const e of after.notes()) ids.add(e.id);
      for (const id of [...ids].sort()) {
        if (only !== null && !only.has(id)) continue;
        const oldPath = notePath(before, id);
        if (oldPath === null) continue;
        const stat = await files.stat(oldPath);
        if (!stat) continue;
        const text = (await files.read(oldPath)) as string;
        const newPath = notePath(after, id);
        const cached = hashes[id];
        const unmodified = cached !== undefined && cached.fp === contentFingerprint(stat);
        const r =
          newPath === null ? { text, changed: false } : respellText(text, before, after, id);
        plan[id] = {
          from: oldPath,
          to: newPath,
          temp: `${oldPath}.respell-${id}`,
          was: await contentHash(text),
          now: await contentHash(r.text),
          unmodified,
        };
      }
    }
    await meta.set(
      META_RESPELL_JOURNAL,
      JSON.stringify({ from, to, remaining: Object.keys(plan), plan } satisfies RespellJournal),
    );
    const saveDests = () =>
      meta.set(
        META_RESPELL_JOURNAL,
        JSON.stringify({ from, to, remaining: Object.keys(plan), plan } satisfies RespellJournal),
      );

    // --- Where each file is now: its temporary name wins (unique to the
    // note), then the destination already chosen, else where it was.
    const where = async (p: RespellPlanEntry): Promise<string | null> => {
      if (p.to !== null && p.to !== p.from && (await files.stat(p.temp))) return p.temp;
      if (p.dest === 'new' && p.to !== null) return (await files.stat(p.to)) ? p.to : null;
      if (p.dest === 'old') return (await files.stat(p.from)) ? p.from : null;
      return (await files.stat(p.from)) ? p.from : null;
    };

    const entries = Object.entries(plan).sort(([a], [b]) => (a < b ? -1 : 1));
    // Deleted or unplaced notes: an untouched file goes, an edited one stays.
    for (const [id, p] of entries) {
      if (p.to !== null) continue;
      const at = await where(p);
      if (at === null) continue;
      if (p.unmodified && (await contentHash((await files.read(at)) as string)) === p.was) {
        await files.remove(at);
        delete hashes[id];
      } else {
        report.kept.push({ id, path: at });
      }
    }
    const placed = entries.filter(([, p]) => p.to !== null) as [
      NoteId,
      RespellPlanEntry & { to: string },
    ][];

    // Moves go through a temporary name first, so that two files trading
    // names (or a chain of renames) never block each other.
    for (const [, p] of placed) {
      if (p.to === p.from || p.dest !== undefined) continue;
      if ((await where(p)) === p.from) await files.rename(p.from, p.temp);
    }
    // Every moving file is out of the way: a destination still taken is
    // taken by a file somewhere else (blocked). Decided once, and journaled.
    let decided = false;
    for (const [, p] of placed) {
      if (p.to === p.from || p.dest !== undefined) continue;
      p.dest = (await files.stat(p.to)) ? 'old' : 'new';
      decided = true;
    }
    if (decided) await saveDests();

    for (const [id, p] of placed) {
      let at = await where(p);
      if (at === null) continue;
      // The text: rewritten unless it already is (or was edited since).
      let text = (await files.read(at)) as string;
      const hash = await contentHash(text);
      let unmodified = p.unmodified;
      if (hash === p.was && p.now !== p.was) {
        const r = respellText(text, before, after, id);
        const stat = (await files.stat(at)) as FileEntry;
        await files.write(at, r.text, { mtime: stat.mtime });
        text = r.text;
        report.rewritten.push(id);
      } else if (hash === p.now && p.now !== p.was) {
        report.rewritten.push(id);
      } else if (hash !== p.was && hash !== p.now) {
        unmodified = false; // edited during the respell: left as it is
      }
      if (p.to !== p.from) {
        const dest = p.dest === 'old' ? p.from : p.to;
        // Blocked, and its old name taken meanwhile: it stays at its temporary name.
        if (at !== dest && p.dest === 'old' && (await files.stat(dest))) {
          report.blocked.push({ id, from: p.from, to: p.to });
          delete hashes[id];
          continue;
        }
        if (at !== dest) {
          await files.rename(at, dest);
          at = dest;
        }
        if (p.dest === 'old') report.blocked.push({ id, from: p.from, to: p.to });
        else report.moved.push({ id, from: p.from, to: p.to });
      }
      const cached = hashes[id];
      const fp = contentFingerprint((await files.stat(at)) as FileEntry);
      if (unmodified && cached) {
        let stored = cached.hash;
        if (merged) {
          stored = await contentHash(readBack(text, after, id, { danglingId: placeholderId }).text);
        }
        hashes[id] = { fp, hash: stored };
      } else delete hashes[id];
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
