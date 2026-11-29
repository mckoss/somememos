// The Browse outline (PLAN.md section 6, "Browse"): the engine's tree
// (`Engine.tree`) turned into the rows a page shows, given which folders are
// open and what the filter says. Pure: no engine calls, no DOM.
//
// Only rows inside open folders are produced, and a folder shows its entries
// a page at a time, so a large second brain renders only what is on screen.

import { names, type engine } from '@somememos/core';

export type TreeFolder = engine.TreeFolder;
export type TreeEntry = engine.TreeEntry;

/** A folder's or a note's purpose, in plain words (never the word "role"). */
export const PURPOSE_WORDS: Readonly<Record<string, string>> = {
  memo: 'Memos',
  dated: 'Diary',
  blog: 'Blog',
  source: 'Sources',
  guide: 'Guidance for agents',
};

/** What a role is for, in plain words; null for none (or excluded, never shown). */
export function purposeOf(role: string | null | undefined): string | null {
  return role ? (PURPOSE_WORDS[role] ?? null) : null;
}

/** Entries a folder shows before a "Show more" row, and how many more each press adds. */
export const PAGE_SIZE = 200;

export interface EntryRow {
  readonly type: 'entry';
  /** The entry's id: stable across renames and moves. */
  readonly key: string;
  readonly entry: TreeEntry;
  /** 1 for the top level (aria-level). */
  readonly level: number;
  /** The folder it is in. */
  readonly parent: TreeFolder;
  /** Position among the rows shown in its folder, from 1, and how many there are (aria-posinset, aria-setsize). */
  readonly pos: number;
  readonly size: number;
  /** Folders only: whether its entries are shown below it. */
  readonly open: boolean;
  /** Where the filter matched in the row's main text, if it did. */
  readonly match: readonly [number, number] | null;
}

/** "Show more" at the end of a folder that holds more than is shown. */
export interface MoreRow {
  readonly type: 'more';
  readonly key: string;
  readonly level: number;
  readonly parent: TreeFolder;
  readonly pos: number;
  readonly size: number;
  /** Entries not shown yet. */
  readonly hidden: number;
}

export type Row = EntryRow | MoreRow;

/** The text a row shows first: a folder's name, a note's title, a second name's file name. */
export function rowLabel(entry: TreeEntry): string {
  if (entry.kind === 'folder') return entry.name;
  if (entry.kind === 'note') return entry.title;
  return stripMd(entry.name);
}

export function stripMd(name: string): string {
  return name.replace(/\.md$/i, '');
}

/** For comparing names and filter text: case-folded, accents dropped. */
export function foldText(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Where `needle` (already folded) is in `text`, in `text`'s own positions; null for no match. */
export function findMatch(text: string, needle: string): [number, number] | null {
  if (needle === '') return null;
  // Fold character by character, so positions map back to the original.
  let folded = '';
  const origin: number[] = [];
  let at = 0;
  for (const ch of text) {
    const f = foldText(ch);
    for (let k = 0; k < f.length; k++) origin.push(at);
    folded += f;
    at += ch.length;
  }
  const found = folded.indexOf(needle);
  if (found < 0) return null;
  const last = origin[found + needle.length - 1] as number;
  const lastChar = String.fromCodePoint(text.codePointAt(last) as number);
  return [origin[found] as number, last + lastChar.length];
}

/** True when the entry's name, or a note's title, holds the filter text. */
export function entryMatches(entry: TreeEntry, needle: string): boolean {
  if (needle === '') return false;
  const texts =
    entry.kind === 'folder'
      ? [entry.name]
      : entry.kind === 'note'
        ? [entry.title, entry.name]
        : [entry.name, entry.title ?? ''];
  return texts.some((t) => foldText(t).includes(needle));
}

export interface RowOptions {
  /** Folder ids the person has open (used when there is no filter). */
  readonly open: ReadonlySet<string>;
  /** The filter text, as typed. */
  readonly filter?: string;
  /**
   * While filtering: folders the person opened (true) or closed (false)
   * themselves. Folders holding a match are otherwise open; others closed.
   */
  readonly filterOpen?: ReadonlyMap<string, boolean>;
  /** Entries shown per folder, by folder id (default `PAGE_SIZE`). */
  readonly shown?: ReadonlyMap<string, number>;
}

export interface Rows {
  readonly rows: Row[];
  /** Entries that match the filter (0 without one). */
  readonly matches: number;
}

/**
 * The rows under `root` (not counting the root itself). Folders first, then
 * notes and second names, in the engine's order.
 */
export function buildRows(root: TreeFolder, options: RowOptions): Rows {
  const needle = foldText((options.filter ?? '').trim());
  const filtering = needle !== '';
  const rows: Row[] = [];
  let matches = 0;

  // While filtering: which folders hold a match somewhere below them.
  const holds = new Map<string, boolean>();
  const holdsMatch = (f: TreeFolder): boolean => {
    const known = holds.get(f.id);
    if (known !== undefined) return known;
    let any = false;
    for (const e of f.entries ?? []) {
      if (entryMatches(e, needle)) {
        matches++;
        any = true;
      }
      if (e.kind === 'folder' && holdsMatch(e)) any = true;
    }
    holds.set(f.id, any);
    return any;
  };
  if (filtering) holdsMatch(root);

  const walk = (folder: TreeFolder, level: number, filtered: boolean): void => {
    const all = folder.entries ?? [];
    const candidates = filtered
      ? all.filter((e) => entryMatches(e, needle) || (e.kind === 'folder' && holdsMatch(e)))
      : all;
    const limit = options.shown?.get(folder.id) ?? PAGE_SIZE;
    const shown = candidates.slice(0, limit);
    const hidden = candidates.length - shown.length;
    const size = shown.length + (hidden > 0 ? 1 : 0);
    shown.forEach((entry, i) => {
      let open = false;
      let below = filtered;
      if (entry.kind === 'folder') {
        if (filtered) {
          const own = options.filterOpen?.get(entry.id);
          const has = holdsMatch(entry);
          open = own ?? has;
          // A folder opened by hand that holds no match shows all it has.
          below = has;
        } else {
          open = filtering
            ? (options.filterOpen?.get(entry.id) ?? false)
            : options.open.has(entry.id);
        }
      }
      const label = rowLabel(entry);
      rows.push({
        type: 'entry',
        key: entry.id,
        entry,
        level,
        parent: folder,
        pos: i + 1,
        size,
        open,
        match: filtering ? findMatch(label, needle) : null,
      });
      if (entry.kind === 'folder' && open) walk(entry, level + 1, below);
    });
    if (hidden > 0) {
      rows.push({
        type: 'more',
        key: `more:${folder.id}`,
        level,
        parent: folder,
        pos: size,
        size,
        hidden,
      });
    }
  };
  walk(root, 1, filtering);
  return { rows, matches };
}

/** Every folder below `root`, depth first, with its depth (1 for the top level). */
export function listFolders(root: TreeFolder): { folder: TreeFolder; level: number }[] {
  const out: { folder: TreeFolder; level: number }[] = [];
  const walk = (f: TreeFolder, level: number) => {
    for (const e of f.entries ?? []) {
      if (e.kind !== 'folder') continue;
      out.push({ folder: e, level });
      walk(e, level + 1);
    }
  };
  walk(root, 1);
  return out;
}

/** The folder at `path` ('' for the root), or null. Compared ignoring case. */
export function findFolder(root: TreeFolder, path: string): TreeFolder | null {
  if (path === '' || path === root.path) return root;
  const want = foldText(path);
  for (const { folder } of listFolders(root)) if (foldText(folder.path) === want) return folder;
  return null;
}

/** The entry with this id, and the folder it is in. */
export function findEntry(
  root: TreeFolder,
  id: string,
): { entry: TreeEntry; parent: TreeFolder } | null {
  for (const e of root.entries ?? []) {
    if (e.id === id) return { entry: e, parent: root };
    if (e.kind === 'folder') {
      const found = findEntry(e, id);
      if (found) return found;
    }
  }
  return null;
}

/** The folders from the top level down to (and including) the one with this id. */
export function ancestorIds(root: TreeFolder, id: string): string[] {
  const path: string[] = [];
  const walk = (f: TreeFolder): boolean => {
    for (const e of f.entries ?? []) {
      if (e.id === id) return true;
      if (e.kind === 'folder') {
        path.push(e.id);
        if (walk(e)) return true;
        path.pop();
      }
    }
    return false;
  };
  return walk(root) ? path : [];
}

/** The paths inside a folder at any depth, by kind (for `previewFolderMove`). */
export function insidePaths(folder: TreeFolder): {
  notes: string[];
  folders: string[];
  others: string[];
} {
  const out = { notes: [] as string[], folders: [] as string[], others: [] as string[] };
  const walk = (f: TreeFolder) => {
    for (const e of f.entries ?? []) {
      if (e.kind === 'folder') {
        out.folders.push(e.path);
        walk(e);
      } else if (e.kind === 'note') out.notes.push(e.path);
      else out.others.push(e.path);
    }
  };
  walk(folder);
  return out;
}

/** A name as the name table compares it: Unicode-normalized (NFC), ignoring capitals. */
export function foldName(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/** The names already used in a folder, folded, to tell whether a new name is free. */
export function takenNames(folder: TreeFolder, except?: string): Set<string> {
  const out = new Set<string>();
  for (const e of folder.entries ?? []) {
    if (e.id !== except) out.add(foldName(e.name));
  }
  return out;
}

/**
 * True when `name` (a folder name, or a file name with `.md`) is free in
 * `folder`, compared as the engine compares names.
 */
export function nameIsFree(folder: TreeFolder, name: string, except?: string): boolean {
  return !takenNames(folder, except).has(foldName(name));
}

/** `folder/name`, or `name` at the top level. */
export function joinPath(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`;
}

/** What a folder holds, in words: "12 notes", "Empty". */
export function folderCount(folder: TreeFolder): string {
  if (folder.total === 0) return (folder.entries?.length ?? 0) === 0 ? 'Empty' : 'No notes';
  return folder.total === 1 ? '1 note' : `${folder.total.toLocaleString('en')} notes`;
}

/** How the rule for names is put to a person, where it is shown. */
export const NAME_RULE = 'Use lower-case words joined by hyphens, like sweet-basil.';

/**
 * A new or changed name a person typed into a name field (#lib/components/
 * NameField.svelte), as the engine takes it (`.md` added for a note), or a
 * reason it can't be used. Names must follow core's rule (`names.isSlug`);
 * this is checked only where someone makes or changes a name.
 */
export function checkNewName(
  typed: string,
  kind: 'folder' | 'note',
): { ok: true; name: string } | { ok: false; reason: string } {
  const name = names.slugName(typed.replace(/\.md$/i, ''));
  if (typed.trim() === '' || name === '') return { ok: false, reason: 'Type a name.' };
  if (!names.isSlug(name)) return { ok: false, reason: NAME_RULE };
  if (names.newNameProblem(name) !== null) return { ok: false, reason: 'That name is too long.' };
  return { ok: true, name: kind === 'note' ? `${name}.md` : name };
}

// Copies with one change, for state a page replaces rather than changes in
// place (its open folders, its filter's open folders, its page sizes).

/** `set` with `keys` added, or removed. */
export function withKeys(
  set: Iterable<string>,
  keys: Iterable<string>,
  remove = false,
): Set<string> {
  const next = new Set(set);
  for (const k of keys) {
    if (remove) next.delete(k);
    else next.add(k);
  }
  return next;
}

/** `map` with each of `keys` set to `value`. */
export function withEntries<V>(
  map: ReadonlyMap<string, V>,
  keys: Iterable<string>,
  value: V,
): Map<string, V> {
  const next = new Map(map);
  for (const k of keys) next.set(k, value);
  return next;
}

/** An empty map, for a page's initial state. */
export const emptyMap = <V>(): Map<string, V> => new Map();
