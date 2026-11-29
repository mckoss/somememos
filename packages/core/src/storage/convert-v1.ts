// The one-time conversion of a version 1 brain to version 2 (PLAN.md section
// 4, "Migration" and "Upgrading"). Pure: it reads what a host gives it (the
// version 1 log, change records, current note paths and, optionally, their
// text) and returns version 2 entries for the host to store in one
// transaction. Every id it makes is derived from the data (`names.derivedId`),
// so converting the same data twice, or on two replicas holding the same log,
// gives the same ids.
//
// Identity. In version 1 an event for item `s` at time `t` scored under
// `resolve(s, t)`: the item it lands on after rename records by time (the
// rule below, once `storage/renames.ts`). Every event that landed on one
// final item is one note's history, so each final item becomes one note id:
// `derivedId('note', 'somememos-v1\0' + item)`. The converted log therefore
// folds to exactly the version 1 scores, note by note, burst rule included.
//
// Names. Each note is created where its history starts, follows the rename
// records that applied (as name records at their times), and ends where the
// brain is now: every current path is a placed note, every other final item
// an unplaced one (a dangling key keeps its display name; a deleted path, its
// last name). Intermediate history the name table cannot hold (two notes at
// one name at once, after a same-second swap, say) is skipped and counted; it
// has no effect on scores. Names are stored without `.md`. Current paths that
// version 2 cannot place as they are (two names equal under case folding,
// a note and a folder with one file name, a name with `:`) get a new name,
// reported so the host can move the file.
//
// The version 1 rename rule, kept here as its only remaining use:
// - An event for item `a` at time `t` follows the first rename of `a` dated at
//   or after `t` (an event at exactly a rename's second counts toward the new
//   name); of several renames of `a` at that second, the smallest id applies.
// - From the new name it follows the first rename dated strictly after the
//   one it just followed, the same way. Renames at one second never chain.

import { dirName, baseName, isMarkdownPath, stripMd } from '../markdown/paths.js';
import { normalizeDanglingKey } from '../markdown/resolve.js';
import { ROOT_FOLDER_ID, derivedId } from '../names/ids.js';
import {
  MAX_DANGLING_NAME_BYTES,
  createFolderRecord,
  newNameProblem,
  createNoteRecord,
  deleteRecord,
  moveRecord,
  renameRecord,
  validateDanglingName,
  validateName,
  type NameRecord,
} from '../names/records.js';
import { NameTable, entryKey } from '../names/table.js';
import { readBack } from '../names/text.js';
import type { EventKind } from '../timescore/kinds.js';
import type { ChangeInput, EventInput, NameInput, NoteId } from './types.js';
import { compareStrings } from './validate.js';

/** A version 1 log entry: an event, or a rename record (`to` is the new item). */
export interface V1LogEntry {
  readonly id: string;
  readonly kind: EventKind | 'rename';
  /** A note path, or a dangling key. */
  readonly item: string;
  /** For a rename: the new item. */
  readonly to?: string;
  readonly time: number;
  readonly client: string;
}

/** A version 1 change record. */
export interface V1Change {
  readonly id: string;
  readonly time: number;
  readonly client: string;
  readonly message: string | null;
  readonly op: string | null;
  readonly paths: readonly string[];
}

/** How version 1 named a conflict copy's original: this, then the original's path (engine/sync.ts in 0.6). */
export const V1_CONFLICT_COPY_MESSAGE = "sync conflict: kept this copy's version of ";

/** The client id on every name entry the conversion makes. */
export const V1_CONVERSION_CLIENT = 'migration-v1';

export interface ConvertV1Input {
  /** The version 1 log, in seq order. */
  readonly log: readonly V1LogEntry[];
  /** The version 1 change records, in seq order. */
  readonly changes?: readonly V1Change[];
  /** Every note path the brain holds now (brain-relative, ending in `.md`). */
  readonly paths: readonly string[];
  /**
   * The visible text of current notes, by path, to convert to the stored
   * form. Paths left out get no stored form in the result.
   */
  readonly texts?: ReadonlyMap<string, string>;
  /** Version 1's display form of dangling keys (`links.display`), when the old index is readable. */
  readonly danglingNames?: ReadonlyMap<string, string>;
  /** Modification times of current paths, to date a note with no other history. Default `now`. */
  readonly mtimes?: ReadonlyMap<string, number>;
  /** The conversion time, Unix seconds: the time of the name entries that set the final state. */
  readonly now: number;
  /** Links to keep as typed when converting texts (links into excluded territory; `names.ReadBackOptions.keepTarget`). */
  readonly keepTarget?: (target: string, sourcePath: string) => boolean;
}

/** A current path the conversion placed under another name. */
export interface ConvertV1Renamed {
  readonly from: string;
  readonly to: string;
  readonly reason: 'name-taken' | 'folder-clash' | 'invalid-name' | 'extension';
}

export interface ConvertV1Report {
  /** Note ids made: one per final version 1 item. */
  readonly notes: number;
  /** Of those, placed at the end (current paths) and unplaced (dangling keys, deleted notes). */
  readonly placed: number;
  readonly unplaced: number;
  readonly folders: number;
  /** Version 1 rename records: applied by the rule, and ignored (a same-second rename of one item with a larger id). */
  readonly renames: { readonly applied: number; readonly ignored: number };
  /** History name records left out because the table could not hold them. Scores are unaffected. */
  readonly historySkipped: number;
  readonly events: number;
  readonly changes: number;
  /** Change records whose conflict-copy message gave a `conflictOf`. */
  readonly conflictOf: number;
  /** Dangling targets made while converting texts (links no version 1 event named). */
  readonly danglingCreated: number;
  /** Current paths placed under another name; the host moves the files. */
  readonly renamed: readonly ConvertV1Renamed[];
}

export interface ConvertV1Result {
  /** Every version 1 event, in order, with its item mapped to a note id. Ids and times unchanged. */
  readonly events: EventInput[];
  /** Name entries to append after `events`, in this order (pending; a server stamps them). */
  readonly names: NameInput[];
  /** Every change record, in order, with `notes` and `conflictOf`. */
  readonly changes: ChangeInput[];
  /** Each current path (as given) → its note id. */
  readonly ids: Readonly<Record<string, NoteId>>;
  /** Each current path (as given) → its path in the converted table (different only when renamed). */
  readonly placedAt: Readonly<Record<string, string>>;
  /** The stored form of every text given, by note id. */
  readonly stored: Readonly<Record<NoteId, string>>;
  /** The converted name table (all of `names` applied). */
  readonly table: NameTable;
  /** The note id of a version 1 item at a time (default: after everything, i.e. the item's own final note). */
  idOf(item: string, time?: number): NoteId;
  readonly report: ConvertV1Report;
}

// ---------------------------------------------------------------------------
// The version 1 rename rule

interface V1Rename {
  readonly id: string;
  readonly item: string;
  readonly to: string;
  readonly time: number;
}

const compareRenames = (a: V1Rename, b: V1Rename): number =>
  a.time - b.time || compareStrings(a.id, b.id);

class V1Renames {
  private readonly byFrom = new Map<string, V1Rename[]>();

  constructor(renames: Iterable<V1Rename>) {
    for (const r of renames) {
      let list = this.byFrom.get(r.item);
      if (!list) this.byFrom.set(r.item, (list = []));
      list.push(r);
    }
    for (const list of this.byFrom.values()) list.sort(compareRenames);
  }

  /** The rename an event for `item` at `time` follows first, or undefined. */
  first(item: string, time: number): V1Rename | undefined {
    return this.byFrom.get(item)?.find((r) => r.time >= time);
  }

  /** Where an event for `item` at `time` landed in version 1. */
  resolve(item: string, time: number): string {
    let current = item;
    let next = this.first(item, time);
    while (next) {
      const at = next.time;
      current = next.to;
      next = this.byFrom.get(current)?.find((r) => r.time > at);
    }
    return current;
  }
}

// ---------------------------------------------------------------------------
// The conversion

const NOTE_SEED = 'somememos-v1\0';
const FOLDER_SEED = 'somememos-v1-folder\0';
const ENTRY_PREFIX = 'v1n-';

/** The note id of a final version 1 item. */
export function v1NoteId(item: string): NoteId {
  return derivedId('note', NOTE_SEED + item);
}

/** A name entry id derived from `seed` (short, and never a version 1 entry's id). */
function entryId(seed: string): string {
  return ENTRY_PREFIX + derivedId('note', `somememos-v1-entry\0${seed}`).slice(2);
}

const LONE_SURROGATES = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** `s` cut to at most `max` UTF-8 bytes, at a code point. */
function cutToBytes(s: string, max: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(s).length <= max) return s;
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = encoder.encode(ch).length;
    if (bytes + n > max) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/** A name version 2 can place: invalid characters replaced, never empty. */
function placeableName(name: string): string {
  if (validateName(name) === null && newNameProblem(name) === null) return name;
  let out = name
    .replace(LONE_SURROGATES, '\ufffd')
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f:/]/g, '-')
    .trim();
  if (out === '' || out === '.' || out === '..') out = 'untitled';
  return out;
}

/** A name an unplaced note may have. */
function unplacedName(name: string): string {
  if (validateDanglingName(name) === null && newNameProblem(name) === null) return name;
  const out = cutToBytes(
    name
      .replace(LONE_SURROGATES, '\ufffd')
      .normalize('NFC')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim(),
    MAX_DANGLING_NAME_BYTES,
  ).trim();
  return out === '' ? 'untitled' : out;
}

type Place =
  | { readonly placed: true; readonly folder: string; readonly name: string }
  | { readonly placed: false; readonly name: string };

/**
 * Converts a version 1 brain (see the top of this file). Throws a RangeError
 * on a malformed version 1 entry (a rename without `to`).
 */
export function convertV1(input: ConvertV1Input): ConvertV1Result {
  const now = input.now;
  const client = V1_CONVERSION_CLIENT;
  const changes = input.changes ?? [];
  const current = [...new Set(input.paths)];

  // -- Rename records and resolution
  const renames: V1Rename[] = [];
  for (const e of input.log) {
    if (e.kind !== 'rename') continue;
    if (typeof e.to !== 'string') throw new RangeError(`rename record ${e.id} has no target`);
    renames.push({ id: e.id, item: e.item, to: e.to, time: e.time });
  }
  const rule = new V1Renames(renames);
  const applying = renames.filter((r) => rule.first(r.item, r.time) === r);
  const resolve = (item: string, time = Infinity): string => rule.resolve(item, time);

  // -- Classes: final items, with where and when each history starts
  interface Class {
    readonly key: string;
    readonly id: NoteId;
    first: { time: number; item: string } | null;
  }
  const classes = new Map<string, Class>();
  const classOf = (key: string): Class => {
    let c = classes.get(key);
    if (!c) classes.set(key, (c = { key, id: v1NoteId(key), first: null }));
    return c;
  };
  const seen = (item: string, time: number): Class => {
    const c = classOf(resolve(item, time));
    const f = c.first;
    if (!f || time < f.time || (time === f.time && compareStrings(item, f.item) < 0)) {
      c.first = { time, item };
    }
    return c;
  };

  const events: EventInput[] = [];
  for (const e of input.log) {
    if (e.kind === 'rename') continue;
    const c = seen(e.item, e.time);
    events.push({ id: e.id, kind: e.kind, item: c.id, time: e.time, client: e.client });
  }
  let conflictOfCount = 0;
  const convertedChanges: ChangeInput[] = changes.map((ch) => {
    const notes = ch.paths.map((p) => seen(p, ch.time).id);
    let conflictOf: NoteId | null = null;
    if (ch.message?.startsWith(V1_CONFLICT_COPY_MESSAGE)) {
      const original = ch.message.slice(V1_CONFLICT_COPY_MESSAGE.length);
      if (original !== '') {
        conflictOf = seen(original, ch.time).id;
        conflictOfCount++;
      }
    }
    return {
      id: ch.id,
      time: ch.time,
      client: ch.client,
      message: ch.message,
      op: ch.op,
      notes,
      conflictOf,
    };
  });
  for (const r of applying) seen(r.item, r.time);
  // A current file dates its note only when nothing else does (a rename keeps a file's mtime).
  for (const p of current) {
    const c = classOf(p);
    c.first ??= { time: Math.min(input.mtimes?.get(p) ?? now, now), item: p };
  }

  // -- Places
  const placeOf = (item: string): Place => {
    if (isMarkdownPath(item)) {
      return { placed: true, folder: dirName(item), name: placeableName(stripMd(baseName(item))) };
    }
    return { placed: false, name: unplacedName(input.danglingNames?.get(item) ?? item) };
  };

  // -- The table, and the name entries that build it
  const table = new NameTable();
  const names: NameInput[] = [];
  let folders = 0;
  const emit = (record: NameRecord, time: number, seed: string): boolean => {
    const result = table.apply(record, table.revision + 1);
    if (!result.ok) return false;
    names.push({ id: entryId(seed), kind: 'name', record, time, client });
    return true;
  };

  /** The folder at `path`, creating what is missing; a segment taken by a note gets `-folder`. */
  const folderAt = (
    path: string,
    time: number,
    renamedSegment?: (reason: 'folder-clash' | 'invalid-name') => void,
  ): string | null => {
    if (path === '') return ROOT_FOLDER_ID;
    let folder = ROOT_FOLDER_ID;
    let at = '';
    for (const raw of path.split('/')) {
      let segment = placeableName(raw);
      const segmentPath = (s: string) => (at === '' ? s : `${at}/${s}`);
      for (let n = 1; ; n++) {
        const key = entryKey('folder', segment);
        const existing = table
          .children(folder)
          .find((e) => entryKey(e.object, e.name as string) === key);
        if (!existing) {
          const id = derivedId('folder', FOLDER_SEED + segmentPath(segment));
          if (table.get(id) !== undefined) return null;
          if (!emit(createFolderRecord(id, folder, segment), time, `folder\0${id}`)) return null;
          folders++;
          folder = id;
          break;
        }
        if (existing.object === 'folder') {
          folder = existing.id;
          break;
        }
        if (!renamedSegment) return null;
        segment = `${placeableName(raw)}-folder${n === 1 ? '' : `-${n}`}`;
      }
      if (renamedSegment && segment !== raw) {
        renamedSegment(segment === placeableName(raw) ? 'invalid-name' : 'folder-clash');
      }
      at = segmentPath(segment);
    }
    return folder;
  };

  /** Moves the note to `place` with the right record, if it fits; returns whether it did. */
  const moveTo = (id: NoteId, place: Place, time: number, seed: string): boolean => {
    const entry = table.get(id);
    if (!place.placed) {
      if (!entry) return emit(createNoteRecord(id, null, place.name), time, seed);
      if (entry.parent !== null) return emit(deleteRecord(entry), time, seed);
      if (entry.name === place.name) return true;
      return emit(createNoteRecord(id, null, place.name), time, seed);
    }
    const folder = folderAt(place.folder, time);
    if (folder === null) return false;
    if (!entry || entry.parent === null) {
      return emit(createNoteRecord(id, folder, place.name), time, seed);
    }
    if (entry.parent === folder) {
      return entry.name === place.name || emit(renameRecord(entry, place.name), time, seed);
    }
    return emit(moveRecord(entry, folder, place.name), time, seed);
  };

  // History: creates at each note's first time, then the renames that applied.
  interface Step {
    readonly time: number;
    readonly order: number;
    readonly seed: string;
    readonly id: NoteId;
    readonly place: Place;
  }
  const steps: Step[] = [];
  for (const c of classes.values()) {
    const f = c.first as { time: number; item: string };
    steps.push({
      time: f.time,
      order: 0,
      seed: `create\0${c.key}`,
      id: c.id,
      place: placeOf(f.item),
    });
  }
  for (const r of applying) {
    const c = classOf(resolve(r.item, r.time));
    steps.push({ time: r.time, order: 1, seed: `rename\0${r.id}`, id: c.id, place: placeOf(r.to) });
  }
  steps.sort((a, b) => a.time - b.time || a.order - b.order || compareStrings(a.seed, b.seed));
  let historySkipped = 0;
  for (const s of steps) {
    // A rename of a note not created yet (it was skipped) is skipped too.
    if (s.order === 1 && table.get(s.id) === undefined) {
      historySkipped++;
      continue;
    }
    if (moveTo(s.id, s.place, s.time, s.seed)) continue;
    historySkipped++;
    // A note whose first place is taken (by a note a same-second rename has
    // not moved out yet, say) still exists from its first time: unplaced,
    // under its name, until a later rename or the final state places it.
    // Without this, a note that is not current would never be created, and
    // its events would name an id the table does not hold.
    if (s.order === 0 && s.place.placed && table.get(s.id) === undefined) {
      emit(createNoteRecord(s.id, null, unplacedName(s.place.name)), s.time, `${s.seed}\0unplaced`);
    }
  }

  // The final state at `now`: unplace whatever is not where it ends, then
  // place every current path, in byte order, renaming what cannot fit.
  const currentClass = new Map<string, Class>(current.map((p) => [p, classOf(p)]));
  const finalPlaced = new Set([...currentClass.values()].map((c) => c.id));
  const wanted = (p: string): string => {
    const place = placeOf(p) as Extract<Place, { placed: true }>;
    return place.folder === '' ? `${place.name}.md` : `${place.folder}/${place.name}.md`;
  };
  const byKey = [...classes.values()].sort((a, b) => compareStrings(a.key, b.key));
  for (const c of byKey) {
    const entry = table.get(c.id);
    if (!entry || entry.parent === null) continue;
    const keep = finalPlaced.has(c.id) && table.path(c.id) === wanted(c.key);
    if (!keep) emit(deleteRecord(entry), now, `final-unplace\0${c.key}`);
  }
  const renamed: ConvertV1Renamed[] = [];
  const placedAt: Record<string, string> = {};
  const ids: Record<string, NoteId> = {};
  const date = new Date(now * 1000).toISOString().slice(0, 10);
  for (const p of [...current].sort(compareStrings)) {
    const c = currentClass.get(p) as Class;
    ids[p] = c.id;
    const place = placeOf(p) as Extract<Place, { placed: true }>;
    let reason: ConvertV1Renamed['reason'] | null = null;
    if (place.name !== stripMd(baseName(p))) reason = 'invalid-name';
    else if (!baseName(p).endsWith('.md')) reason = 'extension';
    if (table.get(c.id)?.parent == null) {
      const folder = folderAt(place.folder, now, (why) => (reason ??= why));
      if (folder === null) throw new Error(`could not place ${p}`);
      let name = place.name;
      for (let n = 1; !emit(createNoteRecord(c.id, folder, name), now, `final\0${p}\0${n}`); n++) {
        name = `${place.name}.conflict-migration-${date}${n === 1 ? '' : `-${n}`}`;
        reason ??= 'name-taken';
        if (n > 1000) throw new Error(`could not place ${p}`);
      }
    }
    const to = table.path(c.id) as string;
    placedAt[p] = to;
    if (to !== p) renamed.push({ from: p, to, reason: reason ?? 'name-taken' });
  }

  // -- Texts to stored form
  const stored: Record<NoteId, string> = {};
  let danglingCreated = 0;
  for (const p of [...current].sort(compareStrings)) {
    const text = input.texts?.get(p);
    if (text === undefined) continue;
    const id = ids[p] as NoteId;
    const back = readBack(text, table, id, {
      danglingId: (key) => {
        const candidate = v1NoteId(key);
        return table.get(candidate) === undefined
          ? candidate
          : derivedId('note', `${NOTE_SEED}dangling\0${key}`);
      },
      ...(input.keepTarget ? { keepTarget: input.keepTarget } : {}),
    });
    for (const r of back.records) {
      if (emit(r, now, `dangling\0${normalizeDanglingKey(r.name as string)}`)) danglingCreated++;
    }
    stored[id] = back.text;
  }

  const placed = table.notes().length;
  return {
    events,
    names,
    changes: convertedChanges,
    ids,
    placedAt,
    stored,
    table,
    idOf: (item, time) => v1NoteId(resolve(item, time ?? Infinity)),
    report: {
      notes: classes.size,
      placed,
      unplaced: classes.size - placed,
      folders,
      renames: { applied: applying.length, ignored: renames.length - applying.length },
      historySkipped,
      events: events.length,
      changes: convertedChanges.length,
      conflictOf: conflictOfCount,
      danglingCreated,
      renamed,
    },
  };
}
