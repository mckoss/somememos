// Name records: every change to an object's (parent folder, name) pair, and
// to a link's target. The name table is derived by replaying them in order.

import { nfc } from '../markdown/resolve.js';
import { isNoteId, type ObjectKind } from './ids.js';

/**
 * What a record does. The record always carries the whole new state, so `op`
 * states intent and lets the table reject a record that no longer fits (a
 * rename of an object that was never created, say).
 *
 * - `create`: a new object. A note may also be created with no folder, as a
 *   dangling link target, and an existing note with no folder (a dangling
 *   target or a deleted note) may be created again in a folder: it keeps its id.
 * - `rename`: a placed object takes a new name in the same folder.
 * - `move`: a placed object goes to another folder, and may take a new name.
 * - `retarget`: a link points at another note, keeping its folder and name.
 * - `delete`: a placed object leaves its folder (see `NameRecord`).
 * - `merge`: the object becomes a permanent alias of `into`, an object of the
 *   same kind. Only the server merges (PLAN.md section 4, "When two replicas
 *   disagree"): two folders created with one name in one folder (the later one,
 *   emptied first, becomes an alias of the first), or two dangling targets
 *   created for one name on different replicas. Allowed for a placed folder
 *   with no placed children, and for an unplaced note; never for a link or a
 *   placed note. Every later read of the alias resolves to `into` (see
 *   `NameView.resolveAlias`); stored text that names the alias is never
 *   rewritten for it.
 */
export type NameOp = 'create' | 'rename' | 'move' | 'retarget' | 'delete' | 'merge';

/**
 * One name record. The event log adds its own fields (time, client, event id);
 * the table reads only these.
 *
 * States, by object kind:
 *
 * - **note**, placed: `parent` is a folder id and `name` its name without
 *   `.md` (the file is `name.md`).
 * - **note**, unplaced: `parent` is null and `name` is still a string. This
 *   is both a dangling link target and a deleted note: a deleted note keeps
 *   its id and its last name, and links to it render as that name. A note is
 *   never without a name.
 * - **folder** or **link**, placed: `parent` and `name` as for a note (a link
 *   is a second file name for a note, so it too is `name.md`).
 * - **folder** or **link**, deleted: `parent` and `name` are both null. A
 *   deleted folder or link is never placed again; its id is not reused.
 *
 * - **merged** (any kind but a link): `parent` and `name` are both null and
 *   `into` names the surviving object. A merged id never changes again.
 *
 * A link record always carries `target`, a note id. No other record has one.
 * Only a merge record carries `into`.
 */
export interface NameRecord {
  op: NameOp;
  id: string;
  object: ObjectKind;
  parent: string | null;
  name: string | null;
  target?: string;
  /** `merge` only: the id this one becomes an alias of. */
  into?: string;
}

/** Why a name is not allowed. */
export type NameProblem =
  'empty' | 'slash' | 'colon' | 'dot' | 'not-nfc' | 'control' | 'whitespace';

/**
 * The longest name a new unplaced note (a dangling target) may get, in UTF-8
 * bytes: the longest file name common file systems allow, so a dangling
 * target can always become a note. (A placed name is bounded by its path:
 * `sync.syncPathProblem`.)
 */
export const MAX_DANGLING_NAME_BYTES = 255;

/**
 * Why a name may not be given to a new object, beyond `validateName` and
 * `validateDanglingName`, or null: longer than `MAX_DANGLING_NAME_BYTES`, or
 * holding a lone surrogate (which has no UTF-8 form: stored or sent it
 * becomes U+FFFD, so two replicas would hold different names). Tables and
 * stores still read such names (entries accepted before 0.7.0 may hold
 * them); new ones are never made: a link with such a target is kept as typed,
 * and the server refuses a record with one.
 */
export function newNameProblem(name: string): 'too-long' | 'surrogate' | null {
  if (name.length * 3 > MAX_DANGLING_NAME_BYTES && utf8Bytes(name) > MAX_DANGLING_NAME_BYTES) {
    return 'too-long';
  }
  if (LONE_SURROGATE.test(name)) return 'surrogate';
  return null;
}

// C0 controls and DEL. Newlines in particular would break links and lines.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
// A lone surrogate has no UTF-8 form: stored or sent, it would become U+FFFD,
// and two replicas would hold different names.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * Checks the name of a placed note, folder or link: not empty, no `/` or `:`,
 * not `.` or `..`, already in Unicode NFC, no control characters, and no
 * leading or trailing whitespace (a link target is trimmed, so such a name
 * could never be typed as one). Returns null when the name is fine.
 *
 * Characters special to wiki-links (`[`, `]`, `|`, `#`, backtick) are allowed
 * in a name; a note so named renders as `id:...` in links (see `linkSpelling`).
 */
export function validateName(name: string): NameProblem | null {
  if (typeof name !== 'string' || name === '') return 'empty';
  if (name.includes('/')) return 'slash';
  if (name.includes(':')) return 'colon';
  if (name === '.' || name === '..') return 'dot';
  return commonProblem(name);
}

/**
 * Checks the name of an unplaced note (a dangling target or a deleted note).
 * It is shown wherever a link to it renders, and may be a folder-qualified
 * target as typed (`projects/Idea`), so `/` and `:` are allowed. Otherwise as
 * `validateName`. (A new one is also checked with `newNameProblem`.)
 */
export function validateDanglingName(name: string): NameProblem | null {
  if (typeof name !== 'string' || name === '') return 'empty';
  return commonProblem(name);
}

function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

function commonProblem(name: string): NameProblem | null {
  if (nfc(name) !== name) return 'not-nfc';
  if (CONTROL.test(name)) return 'control';
  if (name.trim() !== name) return 'whitespace';
  return null;
}

/** True when `name` may name a placed object. */
export function isValidName(name: string): boolean {
  return validateName(name) === null;
}

// Record constructors. They make well-formed records; the table still decides
// whether each one is allowed.

/** Creates a note in `parent`, or with no folder (a dangling target) when `parent` is null. */
export function createNoteRecord(id: string, parent: string | null, name: string): NameRecord {
  return { op: 'create', id, object: 'note', parent, name };
}

/** Creates a folder. */
export function createFolderRecord(id: string, parent: string, name: string): NameRecord {
  return { op: 'create', id, object: 'folder', parent, name };
}

/** Creates a link named `name` in `parent` to the note `target`. */
export function createLinkRecord(
  id: string,
  parent: string,
  name: string,
  target: string,
): NameRecord {
  return { op: 'create', id, object: 'link', parent, name, target };
}

/** What a record constructor needs to know about an existing object. */
export interface CurrentName {
  id: string;
  object: ObjectKind;
  parent: string | null;
  name: string | null;
  target?: string;
}

function withTarget(current: CurrentName, record: NameRecord): NameRecord {
  if (current.object === 'link' && current.target !== undefined) record.target = current.target;
  return record;
}

/** Renames `current` in its folder. */
export function renameRecord(current: CurrentName, name: string): NameRecord {
  const { id, object, parent } = current;
  return withTarget(current, { op: 'rename', id, object, parent, name });
}

/** Moves `current` to `parent`, keeping its name unless `name` is given. */
export function moveRecord(current: CurrentName, parent: string, name?: string): NameRecord {
  const { id, object } = current;
  return withTarget(current, { op: 'move', id, object, parent, name: name ?? current.name });
}

/** Points the link `current` at the note `target`. */
export function retargetRecord(current: CurrentName, target: string): NameRecord {
  const { id, object, parent, name } = current;
  return { op: 'retarget', id, object, parent, name, target };
}

/**
 * Deletes `current`. A note keeps its name (it becomes unplaced, so links to
 * it still render); a folder or link loses it.
 */
export function deleteRecord(current: CurrentName): NameRecord {
  const { id, object } = current;
  const name = object === 'note' ? current.name : null;
  return withTarget(current, { op: 'delete', id, object, parent: null, name });
}

/**
 * Makes `current` (an empty placed folder, or an unplaced note) a permanent
 * alias of `into`, an object of the same kind.
 */
export function mergeRecord(current: CurrentName, into: string): NameRecord {
  const { id, object } = current;
  return { op: 'merge', id, object, parent: null, name: null, into };
}

/** True when `target` may be a link's target: a note id (not a folder, not another link). */
export function isLinkTarget(target: unknown): boolean {
  return typeof target === 'string' && isNoteId(target);
}
