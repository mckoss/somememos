// The outline of a second brain (PLAN.md section 6, "Browse"; IMPLEMENTATION.md
// B.1): every folder with its role and counts, the notes in it, and second
// names marked as such, built from the name table and the indexed titles in
// one pass. Excluded folders, the notes in them and links into them are left
// out before anything is counted, so nothing about them reaches a host.
// Isomorphic: the same result on every host for the same names and index.

import * as markdown from '../markdown/index.js';
import { ROOT_FOLDER_ID } from '../names/ids.js';
import { entryKey, type NameEntry, type NameView } from '../names/table.js';
import type { NoteRecord, NoteRole } from '../storage/types.js';
import {
  EngineError,
  type TreeEntry,
  type TreeFolder,
  type TreeLink,
  type TreeNote,
} from './types.js';

export interface TreeInput {
  readonly view: NameView;
  /** Indexed notes (titles and roles), by id. */
  readonly notes: ReadonlyMap<string, NoteRecord>;
  readonly config: markdown.FolderRolesConfig;
  /** True when the object is in excluded territory (`BrainContext.isExcludedObject`). */
  readonly isExcluded: (id: string) => boolean;
  /** Notes whose text is not on this device (`NoteAbsence`): marked `absent`. */
  readonly absent?: ReadonlySet<string>;
}

const KIND_ORDER = { folder: 0, note: 1, link: 1 } as const;

/** Folders first, then notes and links, each by the name-uniqueness key. */
function compareEntries(a: NameEntry, b: NameEntry): number {
  const k = KIND_ORDER[a.object] - KIND_ORDER[b.object];
  if (k !== 0) return k;
  const ka = entryKey(a.object, a.name as string);
  const kb = entryKey(b.object, b.name as string);
  return ka < kb ? -1 : ka > kb ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Validates `TreeOptions.depth`: a non-negative integer, or undefined for no limit. */
export function treeDepth(depth: unknown): number {
  if (depth === undefined) return Infinity;
  if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 0) {
    throw new EngineError(
      'invalid-argument',
      `depth must be a whole number ≥ 0, not ${String(depth)}`,
    );
  }
  return depth;
}

/**
 * Builds the outline below `start` (a placed folder id, or the root). The
 * caller has resolved and checked `start`; `depth` is from `treeDepth`.
 */
export function buildTree(input: TreeInput, start: string, depth: number): TreeFolder {
  const { view, notes, isExcluded } = input;
  const classifier = markdown.createRoleClassifier(input.config);
  const folderRole = markdown.createFolderRoleResolver(input.config);
  const roleOf = (path: string): NoteRole | null => {
    const role = classifier.classify(path)?.role ?? null;
    return role === 'excluded' ? null : role;
  };
  const visible = (e: NameEntry): boolean => {
    if (e.name === null || isExcluded(e.id)) return false;
    // A second name for an excluded note says nothing about it.
    if (e.object === 'link' && typeof e.target === 'string') {
      const target = view.resolveAlias(e.target);
      if (isExcluded(target)) return false;
    }
    return true;
  };

  const noteOf = (e: NameEntry, path: string): TreeNote => {
    const indexed = notes.get(e.id);
    return {
      kind: 'note',
      id: e.id,
      name: `${e.name as string}.md`,
      path,
      role: indexed?.role ?? roleOf(path),
      title: indexed?.title ?? (e.name as string),
      ...(input.absent?.has(e.id) ? { absent: true as const } : {}),
    };
  };

  const linkOf = (e: NameEntry, path: string): TreeLink => {
    const target = view.resolveAlias(e.target as string);
    const note = view.noteFor(e.id);
    const targetPath = view.path(target);
    const indexed = note === undefined ? undefined : notes.get(note);
    return {
      kind: 'link',
      id: e.id,
      name: `${e.name as string}.md`,
      path,
      target,
      targetPath,
      broken: note === undefined,
      title: indexed?.title ?? null,
      role: note === undefined ? null : (indexed?.role ?? (targetPath ? roleOf(targetPath) : null)),
    };
  };

  const walk = (id: string, name: string, path: string, level: number): TreeFolder => {
    const children = view.children(id).filter(visible).sort(compareEntries);
    let direct = 0;
    let total = 0;
    let folders = 0;
    const entries: TreeEntry[] = [];
    const keep = level < depth;
    for (const c of children) {
      const childPath = path === '' ? c.name : `${path}/${c.name}`;
      if (c.object === 'folder') {
        folders++;
        const sub = walk(c.id, c.name as string, childPath as string, level + 1);
        total += sub.total;
        if (keep) entries.push(sub);
      } else if (c.object === 'note') {
        direct++;
        total++;
        if (keep) entries.push(noteOf(c, `${childPath}.md`));
      } else if (keep) {
        entries.push(linkOf(c, `${childPath}.md`));
      }
    }
    return {
      kind: 'folder',
      id,
      name,
      path,
      role: folderRole(path),
      notes: direct,
      total,
      folders,
      entries: keep ? entries : null,
    };
  };

  if (start === ROOT_FOLDER_ID) return walk(ROOT_FOLDER_ID, '', '', 0);
  const entry = view.get(start) as NameEntry;
  return walk(start, entry.name as string, view.path(start) as string, 0);
}
