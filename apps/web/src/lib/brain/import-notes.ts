// Importing a folder of markdown files into the brain (PLAN.md section 6,
// "Getting notes in"), on permanent ids: every file becomes a note object
// with a name record, and its text is read back into the stored form (links
// by id) against the names as they are once every imported file has a name,
// so a link between two imported files finds its note however they are
// ordered. Worker-only; the caller holds the brain's request queue and runs
// the index pass afterwards.
//
// - A file at a path that already names a note updates that note's text.
// - Two files whose names differ only in case (`Idea.md` and `idea.md`,
//   possible on a case-sensitive file system) cannot both keep their names
//   in one folder: the second is imported as `idea (2).md`, and reported.
// - A folder named like an existing folder in another case is the same
//   folder (`Memos/a.md` goes into `memos/`), and reported.
// - A link into excluded territory is kept as typed (no object is made for
//   it), so the names of excluded notes never reach the name table.

import { indexing, markdown, names, storage } from '@somememos/core';

export interface ImportedFile {
  readonly path: string;
  readonly text: string;
  readonly mtime: number;
}

/** A file that could not keep the path it had. */
export interface ImportRename {
  readonly from: string;
  readonly to: string;
  /** `name-taken`: another imported file has its name in another case; `folder`: an existing folder's spelling was used; `folder-taken`: a note has the folder's name. */
  readonly reason: 'name-taken' | 'folder' | 'folder-taken';
}

export interface ImportNotesResult {
  /** Notes whose text was written. */
  readonly ids: storage.NoteId[];
  /** Files placed under another path than they had. */
  readonly renamed: ImportRename[];
  /** Files that could not be placed at all (an invalid name). */
  readonly skipped: string[];
}

export interface ImportNotesInput {
  readonly stores: storage.Stores;
  readonly text: storage.NoteTextStore;
  readonly config: storage.BrainConfig;
  readonly files: readonly ImportedFile[];
  /** Unix seconds: the time of the name entries. */
  readonly now: number;
  /** Ids for new objects. Default: Web Crypto. */
  readonly newId?: names.IdGenerator;
}

const dirName = (path: string): string => {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
};
const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
const stripMd = (name: string): string => name.replace(/\.md$/i, '');
const join = (folder: string, name: string): string => (folder === '' ? name : `${folder}/${name}`);

/** Gives `files` names and writes their stored form (see the top of this file). */
export async function importNotes(input: ImportNotesInput): Promise<ImportNotesResult> {
  const { stores, config, now } = input;
  const newId = input.newId ?? names.idGenerator();
  const classifier = markdown.createRoleClassifier(config.roles);
  const excluded = new indexing.ExcludedLinks((p) => classifier.classify(p)?.role ?? null);
  const keepExcluded = indexing.keepExcludedTargets(excluded);
  const client = config.clientId;

  // 1. Names for every file, checked against the table as it grows.
  let table = (await storage.refreshNames(stores.events, stores.names)).table;
  const records: names.NameRecord[] = [];
  const apply = (record: names.NameRecord): boolean => {
    const r = table.apply(record, table.revision + 1);
    if (r.ok) records.push(record);
    return r.ok;
  };
  const placed = new Map<string, { id: storage.NoteId; file: ImportedFile }>();
  const mine = new Set<string>();
  const renamed: ImportRename[] = [];
  const skipped: string[] = [];
  const files = [...input.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  for (const file of files) {
    const existing = table.lookupNote(file.path);
    if (existing !== undefined && !mine.has(existing)) {
      // An existing note (in this spelling or another): its text is replaced.
      placed.set(existing, { id: existing, file });
      mine.add(existing);
      continue;
    }
    const folders = names.ensureFolders(table, dirName(file.path), newId);
    if (!folders.ok) {
      // A note already has the folder's name: the file cannot go there.
      skipped.push(file.path);
      continue;
    }
    for (const r of folders.records) apply(r);
    const folderPath = table.path(folders.folder) ?? '';
    const stem = stripMd(baseName(file.path));
    if (!names.isValidName(stem)) {
      skipped.push(file.path);
      continue;
    }
    let name = stem;
    const taken = (candidate: string): boolean =>
      table.lookup(join(folderPath, `${candidate}.md`)) !== undefined;
    for (let n = 2; taken(name); n++) name = `${stem} (${n})`;
    const key = names.normalizeDanglingKey(name);
    const id = table.danglingByKey(key).find((d) => table.get(d)?.parent === null) ?? newId('note');
    if (!apply(names.createNoteRecord(id, folders.folder, name))) {
      skipped.push(file.path);
      continue;
    }
    mine.add(id);
    placed.set(id, { id, file });
    const to = table.path(id) as string;
    if (to !== file.path) {
      renamed.push({
        from: file.path,
        to,
        reason: name !== stem ? 'name-taken' : 'folder',
      });
    }
  }
  await appendNames(stores, records.splice(0), now, client);
  table = (await storage.refreshNames(stores.events, stores.names)).table;

  // 2. Every text read back against those names; dangling targets are made
  // (and reused) as they are first linked.
  const ids: storage.NoteId[] = [];
  const writes: { id: storage.NoteId; stored: string; mtime: number }[] = [];
  for (const { id, file } of placed.values()) {
    const back = names.readBack(file.text, table, id, {
      newId,
      danglingId: (k) =>
        table.danglingByKey(k).find((d) => table.get(d)?.parent === null) ?? newId('note'),
      keepTarget: (target, source) =>
        keepExcluded(target, source) && names.resolveTarget(table, target, source).kind !== 'id',
    });
    for (const r of back.records) apply(r);
    writes.push({ id, stored: back.text, mtime: file.mtime });
  }
  await appendNames(stores, records, now, client);
  for (const w of writes) {
    await input.text.write(w.id, w.stored, { mtime: w.mtime });
    ids.push(w.id);
  }
  return { ids, renamed, skipped };
}

async function appendNames(
  stores: storage.Stores,
  records: readonly names.NameRecord[],
  now: number,
  client: string,
): Promise<void> {
  if (records.length === 0) return;
  await stores.events.append(
    records.map((record) => ({
      id: storage.newId(),
      kind: 'name' as const,
      record,
      time: now,
      client,
    })),
    { now },
  );
  await storage.refreshNames(stores.events, stores.names);
}
