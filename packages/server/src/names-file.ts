// `names.json`: the brain's name table, committed to its git repository with
// every change to it (PLAN.md section 4, "Details settled after mapping the
// code"), so that every commit says what each `<note id>.md` file was called
// at that commit. History, restore and the public blog read the names of a
// commit from it, without the database. A rename is a commit that touches
// only this file.
//
// The file holds the table's current state, not its history: every placed
// object and every unplaced note (a dangling target or a deleted note keeps
// its name), and every alias with the id it was merged into. Deleted folders
// and links are left out (they name nothing). It is written sorted by id, so
// the same table always gives the same bytes and an unchanged table makes no
// commit.

import { names } from '@somememos/core';

/** The file's name at the root of a brain repository. */
export const NAMES_FILE = 'names.json';

/** The format of `names.json` this server writes and reads. */
export const NAMES_FILE_FORMAT = 1;

/** One object in `names.json`. */
export interface NamesFileObject {
  readonly id: string;
  readonly object: names.ObjectKind;
  /** The folder holding it; null for an unplaced note. */
  readonly parent: string | null;
  readonly name: string;
  /** A link's target note. */
  readonly target?: string;
}

export interface NamesFile {
  readonly format: typeof NAMES_FILE_FORMAT;
  /** The mutation number of the last name entry the table includes (0 for none). */
  readonly mutation: number;
  readonly objects: readonly NamesFileObject[];
  /** Merged ids: each is an alias of `into`. */
  readonly aliases: readonly { readonly id: string; readonly into: string }[];
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The file for `table` (whose last name entry took `mutation`). */
export function namesFileOf(table: names.NameView, mutation: number): NamesFile {
  const objects: NamesFileObject[] = [];
  for (const e of table.entries()) {
    if (e.name === null) continue; // a deleted folder or link
    if (e.parent === null && e.object !== 'note') continue;
    objects.push({
      id: e.id,
      object: e.object,
      parent: e.parent,
      name: e.name,
      ...(e.object === 'link' && e.target !== undefined ? { target: e.target } : {}),
    });
  }
  objects.sort(byId);
  const aliases = table
    .aliases()
    .filter((a) => a.into !== undefined)
    .map((a) => ({ id: a.id, into: a.into as string }))
    .sort(byId);
  return { format: NAMES_FILE_FORMAT, mutation, objects, aliases };
}

/** The file's text: one object per line, so a rename is a one-line diff. */
export function serializeNamesFile(file: NamesFile): string {
  const lines = [
    `{"format":${file.format},"mutation":${file.mutation},`,
    `"objects":[`,
    file.objects.map((o) => JSON.stringify(o)).join(',\n'),
    `],"aliases":[`,
    file.aliases.map((a) => JSON.stringify(a)).join(',\n'),
    `]}`,
  ];
  return `${lines.join('\n')}\n`;
}

/** Parses `names.json`; throws a RangeError for anything this server did not write. */
export function parseNamesFile(text: string): NamesFile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RangeError('names.json is not JSON');
  }
  const file = value as Partial<NamesFile> | null;
  if (
    !file ||
    typeof file !== 'object' ||
    file.format !== NAMES_FILE_FORMAT ||
    !Array.isArray(file.objects) ||
    !Array.isArray(file.aliases) ||
    typeof file.mutation !== 'number'
  ) {
    throw new RangeError('names.json is not in a format this server reads');
  }
  return file as NamesFile;
}

/**
 * The name table `file` describes: folders first (shallowest first), then
 * notes, then links, then aliases. Objects the table refuses are left out
 * (the file was written from a valid table, so there are none).
 */
export function tableOfNamesFile(file: NamesFile): names.NameTable {
  const table = new names.NameTable();
  let seq = 0;
  const folders = new Map(file.objects.filter((o) => o.object === 'folder').map((o) => [o.id, o]));
  const depth = new Map<string, number>();
  const depthOf = (id: string, guard = 0): number => {
    if (id === names.ROOT_FOLDER_ID || guard > folders.size) return 0;
    const known = depth.get(id);
    if (known !== undefined) return known;
    const f = folders.get(id);
    const d = f && f.parent !== null ? depthOf(f.parent, guard + 1) + 1 : 1;
    depth.set(id, d);
    return d;
  };
  const ordered = [...folders.values()].sort((a, b) => depthOf(a.id) - depthOf(b.id) || byId(a, b));
  for (const f of ordered) {
    table.apply(names.createFolderRecord(f.id, f.parent ?? names.ROOT_FOLDER_ID, f.name), ++seq);
  }
  for (const n of file.objects) {
    if (n.object === 'note') table.apply(names.createNoteRecord(n.id, n.parent, n.name), ++seq);
  }
  for (const l of file.objects) {
    if (l.object === 'link' && l.parent !== null && l.target !== undefined) {
      table.apply(names.createLinkRecord(l.id, l.parent, l.name, l.target), ++seq);
    }
  }
  for (const a of file.aliases) {
    const kind = names.idKind(a.id) ?? 'note';
    table.apply(
      names.mergeRecord({ id: a.id, object: kind, parent: null, name: null }, a.into),
      ++seq,
    );
  }
  return table;
}
