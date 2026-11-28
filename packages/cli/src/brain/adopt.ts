// Adopting many new files at once (the first index of an existing folder, or
// a large copy into the brain). Core's working-folder step adopts unknown
// files one at a time, and each adoption, and each dangling target a file
// names for the first time, is a separate name write followed by a respell
// of every file in the folder: quadratic in the number of files (minutes for
// a few thousand notes). This does the same work in one write: the same
// records core's step would make (each file a note in its folder, creating
// folders, claiming a dangling target of its name; then the dangling targets
// its links need), appended as one batch, so the next index pass respells
// once and finds nothing left to adopt.
//
// It follows core's rules (engine/context.ts, `prepareWorking`,
// `createRecords`, `readBackOptions`): only when no known file is missing (a
// missing file means the new ones may be renames, which are never guessed),
// only markdown files with a role that is not excluded, at normalized paths
// the table can hold; and links into excluded territory make no object.
// Below `BULK_ADOPT_MIN` files it does nothing and core adopts them.

import { indexing, markdown, names, storage } from '@somememos/core';

/** Fewer unknown files than this are left to core's own (one at a time) adoption. */
export const BULK_ADOPT_MIN = 16;

export interface BulkAdoptOptions {
  readonly stores: storage.Stores;
  readonly working: storage.WorkingFolder;
  readonly files: storage.FileStore;
  readonly config: storage.BrainConfig;
  readonly now: () => number;
  /** Ids for new objects. Default: random. */
  readonly newId?: names.IdGenerator;
  /** Default `BULK_ADOPT_MIN`. */
  readonly min?: number;
}

/** Adopts every unknown file at once when there are many (see the top of this file). Returns the notes made. */
export async function adoptInBulk(
  options: BulkAdoptOptions,
): Promise<{ id: storage.NoteId; path: string }[]> {
  const { stores, working, files, config } = options;
  const classifier = markdown.createRoleClassifier(config.roles);
  const roleAt = (path: string) => classifier.classify(path)?.role ?? null;
  // The names must be current (entries appended since the last refresh, an
  // import's say), and the folder at them, or its scan is of another revision.
  const { head } = await storage.refreshNames(stores.events, stores.names);
  if ((await working.revision()) !== head) return [];
  const scan = await working.scan();
  if (scan.missing.some((m) => roleAt(m.path) !== 'excluded')) return [];
  const excludedFiles: string[] = [];
  const candidates: string[] = [];
  for (const path of scan.unknown) {
    if (!markdown.isMarkdownPath(path)) continue;
    const role = roleAt(path);
    if (role === 'excluded') excludedFiles.push(path);
    else if (role !== null && markdown.normalizePath(path) === path) candidates.push(path);
  }
  if (candidates.length < (options.min ?? BULK_ADOPT_MIN)) return [];

  const newId = options.newId ?? names.idGenerator();
  const table = await storage.namesAt(stores.names, head);
  const records: names.NameRecord[] = [];
  const add = (record: names.NameRecord): boolean => {
    const r = table.apply(record, table.revision + 1);
    if (r.ok) records.push(record);
    return r.ok;
  };

  // Notes for the files, in their folders (claiming a dangling target of their name).
  const adopted: { id: string; path: string }[] = [];
  for (const path of [...candidates].sort()) {
    if (table.lookup(path) !== undefined) continue;
    const name = markdown.stripMd(markdown.baseName(path));
    if (!names.isValidName(name)) continue;
    const folders = names.ensureFolders(table, markdown.dirName(path), newId);
    if (!folders.ok) continue;
    if (!folders.records.every(add)) continue;
    const claimed = table
      .danglingByKey(names.normalizeDanglingKey(name))
      .find((id) => table.get(id)?.parent === null);
    const id = claimed ?? newId('note');
    if (add(names.createNoteRecord(id, folders.folder, name))) adopted.push({ id, path });
  }

  // The dangling targets their links need, made once per name; links into
  // excluded territory keep their target as typed and make nothing.
  const excludedPaths = [...excludedFiles];
  for (const n of table.notes()) {
    const p = table.path(n.id);
    if (p !== null && roleAt(p) === 'excluded') excludedPaths.push(p);
  }
  const excluded = new indexing.ExcludedLinks((p) => classifier.classify(p)?.role, excludedPaths);
  const keepTarget = (target: string, source: string) =>
    excluded.has(target, source) && names.resolveTarget(table, target, source).kind !== 'id';
  for (const a of adopted) {
    const visible = await files.read(a.path);
    if (visible === undefined) continue;
    const back = names.readBack(visible, table, a.id, { newId, keepTarget });
    for (const record of back.records) add(record);
  }

  if (records.length === 0) return [];
  const time = options.now();
  const entries: storage.NameInput[] = records.map((record) => ({
    id: storage.newId(),
    kind: 'name',
    record,
    time,
    client: config.clientId,
  }));
  await stores.events.append(entries, { now: time });
  await storage.refreshNames(stores.events, stores.names);
  return adopted;
}
