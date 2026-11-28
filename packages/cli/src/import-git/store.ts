// Storing what `importGitHistory` read (by path, version 1 shapes) as version
// 2: core's `storage.convertV1` gives every note an id as its path appears in
// the history, turns git's renames into name records, and maps events and
// change records to ids. All of its ids are derived from the data, so
// storing the same history again adds nothing.
//
// Two cases:
// - A brain whose names are still empty (never indexed: `somememos init`
//   on an existing folder, then `import-git`): the whole history is stored,
//   name records included, ending at the files as they are now. A file the
//   conversion had to give another name (two names equal ignoring case, say)
//   is moved, and reported.
// - A brain that already has names (it was indexed first): each note that
//   exists now keeps the id it has, and the history's events and change
//   records are mapped onto it (as `Engine.importLog` maps a version 1
//   export), so its scores and 'somememos log' include the history from git.
//   A dangling target the brain already has keeps its id too. Name records
//   are added only for notes that no longer exist: the names of notes that
//   exist now start where the brain's own names start, since the name table
//   is replayed in the order entries were added and cannot hold an earlier
//   history for them.

import { markdown, names, storage } from '@somememos/core';
import { IMPORT_CLIENT } from './import.js';
import type { ImportedHistory } from './import.js';

export interface StoreImportInput {
  readonly history: ImportedHistory;
  /** Every note path the brain holds now (markdown files with a role, not excluded). */
  readonly paths: readonly string[];
  /** The brain's names now. */
  readonly table: names.NameView;
  readonly now: number;
}

export interface PreparedImport {
  /** True when the brain had no names: the whole history, name records included. */
  readonly fresh: boolean;
  readonly names: storage.NameInput[];
  readonly events: storage.EventInput[];
  readonly changes: storage.ChangeInput[];
  /** Files the conversion placed under another name (fresh only); the host moves them. */
  readonly renamed: readonly storage.ConvertV1Renamed[];
  readonly report: storage.ConvertV1Report;
}

/** True when a name table holds nothing but the root folder. */
export function isEmptyTable(table: names.NameView): boolean {
  return table.entries().every((e) => e.id === names.ROOT_FOLDER_ID);
}

/** Converts the history for this brain (see the top of this file). Pure. */
export function prepareImport(input: StoreImportInput): PreparedImport {
  const { history, table } = input;
  const fresh = isEmptyTable(table);
  const existing = new Map<string, string>();
  if (!fresh) {
    for (const n of table.notes()) {
      const p = table.path(n.id);
      if (p !== null) existing.set(p, n.id);
    }
  }
  const paths = fresh ? [...input.paths] : [...existing.keys()];
  const result = storage.convertV1({
    log: history.log,
    changes: history.changes,
    paths,
    now: input.now,
  });
  const asImport = (n: storage.NameInput): storage.NameInput => ({ ...n, client: IMPORT_CLIENT });
  if (fresh) {
    return {
      fresh,
      names: result.names.map(asImport),
      events: result.events,
      changes: result.changes,
      renamed: result.report.renamed,
      report: result.report,
    };
  }

  // Map the conversion's ids onto this brain's: notes at the paths they have
  // now, folders by path, and dangling targets by their key.
  const remap = new Map<string, string>();
  for (const [path, id] of existing) {
    const v1 = result.ids[path];
    if (v1 !== undefined && v1 !== id) remap.set(v1, id);
  }
  for (const f of result.table.folders()) {
    const path = result.table.path(f.id);
    const here = path === null ? undefined : table.lookup(path);
    if (here !== undefined && names.isFolderId(here) && here !== f.id) remap.set(f.id, here);
  }
  const danglingKeys = new Set(
    history.log.filter((e) => !markdown.isMarkdownPath(e.item)).map((e) => e.item),
  );
  for (const key of danglingKeys) {
    const v1 = result.idOf(key);
    const entry = result.table.get(v1);
    if (!entry || entry.parent !== null) continue; // it became a note
    const here = table.danglingByKey(names.normalizeDanglingKey(entry.name ?? key))[0];
    if (here !== undefined && here !== v1) remap.set(v1, here);
  }
  const map = (id: string) => remap.get(id) ?? id;
  const mapped = result.names
    .filter((n) => !remap.has(n.record.id))
    .map((n) => {
      const r = n.record as names.NameRecord & { parent: string | null };
      const record = {
        ...r,
        parent: r.parent === null ? null : map(r.parent),
        ...(r.target !== undefined ? { target: map(r.target) } : {}),
        ...(r.into !== undefined ? { into: map(r.into) } : {}),
      } as names.NameRecord;
      return asImport({ ...n, record });
    });
  return {
    fresh,
    names: mapped,
    events: result.events.map((e) => ({ ...e, item: map(e.item) })),
    changes: result.changes.map((c) => ({
      ...c,
      notes: storage.normalizeChangeNotes(c.notes.map(map)),
      conflictOf: c.conflictOf ? map(c.conflictOf) : null,
    })),
    renamed: [],
    report: result.report,
  };
}

/** Appends a prepared import in batches. Returns what was new and what was already stored. */
export async function appendImport(
  events: storage.EventLog,
  nameStore: storage.NameStore,
  prepared: PreparedImport,
  options: { readonly now: number; readonly batchSize?: number },
): Promise<{
  readonly appended: { names: number; log: number; changes: number };
  readonly duplicates: { names: number; log: number; changes: number };
}> {
  const size = options.batchSize ?? 2000;
  const appended = { names: 0, log: 0, changes: 0 };
  const duplicates = { names: 0, log: 0, changes: 0 };
  const now = { now: options.now };
  for (let i = 0; i < prepared.names.length; i += size) {
    const r = await events.append(prepared.names.slice(i, i + size), now);
    appended.names += r.appended;
    duplicates.names += r.duplicates;
  }
  for (let i = 0; i < prepared.events.length; i += size) {
    const r = await events.append(prepared.events.slice(i, i + size), now);
    appended.log += r.appended;
    duplicates.log += r.duplicates;
  }
  for (let i = 0; i < prepared.changes.length; i += size) {
    const r = await events.appendChanges(prepared.changes.slice(i, i + size), now);
    appended.changes += r.appended;
    duplicates.changes += r.duplicates;
  }
  await storage.refreshNames(events, nameStore);
  return { appended, duplicates };
}
