// The name table: each object's current (parent folder, name), derived by
// replaying name records in order. A table can be read as of any earlier
// revision through cheap snapshots.

import { foldName, normalizeDanglingKey } from '../markdown/resolve.js';
import { ROOT_FOLDER_ID, idKind, type IdGenerator, type ObjectKind } from './ids.js';
import {
  createFolderRecord,
  isLinkTarget,
  validateDanglingName,
  validateName,
  type NameProblem,
  type NameRecord,
} from './records.js';

/** One object as a table sees it at some revision. */
export interface NameEntry {
  readonly id: string;
  readonly object: ObjectKind;
  /** The folder holding it, or null when it is unplaced (a note) or deleted (a folder or link). */
  readonly parent: string | null;
  /** Its name (without `.md` for notes and links), or null for a deleted folder or link. */
  readonly name: string | null;
  /** A link's target note id, as recorded (it may be an alias; `noteFor` resolves it). */
  readonly target?: string;
  /** For a merged object (an alias): the id it was merged into. */
  readonly into?: string;
  /** Sequence number of the record that last changed it. */
  readonly seq: number;
}

/** Why the table refused a record. A refused record changes nothing. */
export type NameRejection =
  /** `seq` is not an integer greater than the table's revision. */
  | { reason: 'out-of-order'; revision: number }
  /** The record is malformed: bad id or kind, a state its kind cannot have, or an op that does not fit it. */
  | { reason: 'invalid-record'; detail: string }
  /** The name is not allowed. */
  | { reason: 'invalid-name'; problem: NameProblem }
  /** A rename, move, retarget or delete of an id that is unknown or not placed. */
  | { reason: 'unknown-id' }
  /** A create of an id that already exists (an unplaced note excepted). */
  | { reason: 'id-exists' }
  /** The parent is not the root or a placed folder. */
  | { reason: 'missing-parent'; parent: string }
  /**
   * Another object already has that name in that folder (compared
   * case-insensitively, NFC-normalized, notes and links as `name.md`).
   * `existing` says which, so a caller can merge two folders.
   */
  | { reason: 'name-taken'; existing: string; object: ObjectKind }
  /** A folder moved into itself or into a folder inside it. */
  | { reason: 'cycle' }
  /** Deleting a folder that still holds placed objects. */
  | { reason: 'folder-not-empty' }
  /** A link whose target is not a note id (a folder, another link, or not an id). */
  | { reason: 'invalid-target'; target: string }
  /** Any record for an id that was merged: an alias never changes again. */
  | { reason: 'merged'; into: string }
  /**
   * A merge that is not allowed: into itself, into an alias, into an unknown
   * object, one of another kind or a deleted folder, or of a placed note.
   */
  | { reason: 'invalid-merge'; detail: string };

export type ApplyResult = { ok: true; revision: number } | ({ ok: false } & NameRejection);

/** Read access to a name table at one revision. */
export interface NameView {
  /** The sequence number of the last record applied, or 0 for an empty table. */
  readonly revision: number;
  /** A view that stays at this revision however the table changes later. */
  snapshot(): NameSnapshot;
  /**
   * The object with this id, placed or not, or undefined if unknown. An
   * alias resolves to the object it was merged into (`resolveAlias`): the
   * entry returned then carries the survivor's id.
   */
  get(id: string): NameEntry | undefined;
  /**
   * The id an alias resolves to, following merges of merges to the end; any
   * other id (known or not) unchanged.
   */
  resolveAlias(id: string): string;
  /** True when `id` was merged into another object. */
  isAlias(id: string): boolean;
  /** Every alias, as recorded (with its `into`), in the order they first appeared. */
  aliases(): NameEntry[];
  /**
   * The object's path: `a/b/Note.md` for a note or link, `a/b` for a folder,
   * `` for the root. Null when unknown or not placed. An alias has its
   * survivor's path.
   */
  path(id: string): string | null;
  /**
   * The object at `path` (a note or link as `a/Note.md`, a folder as `a/b`,
   * the root as ``), matched case-insensitively and NFC-normalized. A link's
   * own id, not its target's.
   */
  lookup(path: string): string | undefined;
  /**
   * The note at `path`, following a link to its target. Undefined when the
   * path names nothing, a folder, or a broken link.
   */
  lookupNote(path: string): string | undefined;
  /** The placed objects in a folder, by folded name. */
  children(folder: string): NameEntry[];
  /** Placed notes, in the order they first appeared. */
  notes(): NameEntry[];
  /** Unplaced notes (dangling targets and deleted notes). */
  unplacedNotes(): NameEntry[];
  /** Placed folders, not counting the root. */
  folders(): NameEntry[];
  /** Placed links, broken or not. */
  links(): NameEntry[];
  /** Placed links whose target is `note`. */
  linksTo(note: string): NameEntry[];
  /**
   * The note a link leads to: its target when that note is placed, else
   * undefined (the link is broken). For a note id, the note itself if placed.
   */
  noteFor(id: string): string | undefined;
  /**
   * Unplaced notes whose name has this `normalizeDanglingKey`, earliest first
   * (by the record that last changed them). Reading back binds a link to the
   * first.
   */
  danglingByKey(key: string): string[];
  /** Every object the table knows, aliases excepted (see `aliases`), in the order they first appeared. */
  entries(): NameEntry[];
}

/** The key a name occupies in its folder. Notes and links are the file `name.md`. */
export function entryKey(object: ObjectKind, name: string): string {
  return foldName(object === 'folder' ? name : `${name}.md`);
}

interface Version {
  readonly seq: number;
  readonly parent: string | null;
  readonly name: string | null;
  readonly target?: string;
  readonly into?: string;
}

interface History {
  /** Every object's versions, oldest first. Shared by the table and its snapshots, only appended to. */
  readonly objects: Map<string, { object: ObjectKind; versions: Version[] }>;
  /** Sequence numbers of applied records, ascending. */
  readonly seqs: number[];
  /** The id each applied record named, parallel to `seqs`. */
  readonly ids: string[];
}

/** The last element at or below `seq` in an ascending list, by binary search. */
function lastAtOrBefore<T>(list: readonly T[], seq: number, key: (t: T) => number): T | undefined {
  const i = countAtOrBefore(list, seq, key);
  return i === 0 ? undefined : list[i - 1];
}

/** How many elements of an ascending list are at or below `seq`. */
function countAtOrBefore<T>(list: readonly T[], seq: number, key: (t: T) => number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(list[mid] as T) <= seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const identity = (s: number): number => s;

function toEntry(id: string, object: ObjectKind, v: Version): NameEntry {
  const entry: { -readonly [K in keyof NameEntry]: NameEntry[K] } = {
    id,
    object,
    parent: v.parent,
    name: v.name,
    seq: v.seq,
  };
  if (v.target !== undefined) entry.target = v.target;
  if (v.into !== undefined) entry.into = v.into;
  return entry;
}

const ROOT_ENTRY: NameEntry = {
  id: ROOT_FOLDER_ID,
  object: 'folder',
  parent: null,
  name: null,
  seq: 0,
};

/** The objects (other than aliases) whose name has this key, as `normalizeDanglingKey`. */
const nameKeyOf = (name: string): string => normalizeDanglingKey(name);

interface Derived {
  entries: NameEntry[];
  aliases: NameEntry[];
  /** Every object, aliases included, as recorded. */
  byId: Map<string, NameEntry>;
  children: Map<string, Map<string, NameEntry>>;
  dangling: Map<string, string[]>;
  linksByTarget: Map<string, NameEntry[]>;
  /** Objects other than aliases, by `normalizeDanglingKey` of their name. */
  nameKeys: Map<string, string[]>;
  /** Aliases by the id they were merged into. */
  mergedFrom: Map<string, string[]>;
}

/**
 * Where a snapshot that is its table's current one reads from: the table
 * itself, whose head indexes are kept up to date record by record. A
 * module-private key, so it is not part of either class's interface.
 */
const LIVE = Symbol('live');

/**
 * A name table frozen at one revision. While it is its table's current
 * snapshot it reads the table's live indexes; once the table moves on, it
 * builds its own on first use.
 */
export class NameSnapshot implements NameView {
  readonly revision: number;
  readonly #history: History;
  readonly #seq: number;
  #derived: Derived | null = null;
  readonly #paths = new Map<string, string | null>();
  /** The table, while this is its current snapshot (set and cleared by the table). */
  [LIVE]: NameTable | null = null;

  constructor(history: History, seq: number) {
    this.#history = history;
    this.#seq = seq;
    this.revision = lastAtOrBefore(history.seqs, seq, identity) ?? 0;
  }

  /**
   * An opaque token shared by a table and every snapshot of it. Two views
   * with the same lineage are revisions of one history, so the later one is
   * the earlier one plus the records `changedSince` lists.
   */
  get lineage(): object {
    return this.#history;
  }

  /**
   * The ids named by the records applied after `revision`, up to this
   * snapshot's revision, each once, in order. Empty when `revision` is this
   * one or later.
   */
  changedSince(revision: number): string[] {
    const seqs = this.#history.seqs;
    const from = countAtOrBefore(seqs, revision, identity);
    const to = countAtOrBefore(seqs, this.revision, identity);
    return [...new Set(this.#history.ids.slice(from, to))];
  }

  /** The objects other than aliases whose name has this `normalizeDanglingKey`, in order of appearance. */
  withNameKey(key: string): string[] {
    const live = this[LIVE];
    if (live) return live.withNameKey(key);
    return [...(this.#index().nameKeys.get(key) ?? [])];
  }

  /** The aliases that resolve to `id` (merged into it, or into one of its aliases), in no set order. */
  aliasesOf(id: string): string[] {
    const live = this[LIVE];
    if (live) return live.aliasesOf(id);
    const { mergedFrom } = this.#index();
    const out: string[] = [];
    const stack = [id];
    while (stack.length > 0) {
      for (const a of mergedFrom.get(stack.pop() as string) ?? []) {
        out.push(a);
        stack.push(a);
      }
    }
    return out;
  }

  snapshot(): NameSnapshot {
    return this;
  }

  get(id: string): NameEntry | undefined {
    const live = this[LIVE];
    if (live) return live.get(id);
    return this.#raw(this.resolveAlias(id));
  }

  resolveAlias(id: string): string {
    const live = this[LIVE];
    if (live) return live.resolveAlias(id);
    let current = id;
    // Merging into an alias is refused, so chains never loop; the bound is a guard.
    for (let i = 0; i <= this.#history.objects.size; i++) {
      const into = this.#raw(current)?.into;
      if (into === undefined) return current;
      current = into;
    }
    return current;
  }

  isAlias(id: string): boolean {
    const live = this[LIVE];
    if (live) return live.isAlias(id);
    return this.#raw(id)?.into !== undefined;
  }

  aliases(): NameEntry[] {
    const live = this[LIVE];
    if (live) return live.aliases();
    return [...this.#index().aliases];
  }

  /** The object as recorded at this revision, aliases not followed. */
  #raw(id: string): NameEntry | undefined {
    if (id === ROOT_FOLDER_ID) return ROOT_ENTRY;
    if (this.#derived) return this.#derived.byId.get(id);
    const h = this.#history.objects.get(id);
    if (!h) return undefined;
    const v = lastAtOrBefore(h.versions, this.#seq, (x) => x.seq);
    return v ? toEntry(id, h.object, v) : undefined;
  }

  path(id: string): string | null {
    const live = this[LIVE];
    if (live) return live.path(id);
    if (id === ROOT_FOLDER_ID) return '';
    const cached = this.#paths.get(id);
    if (cached !== undefined) return cached;
    const entry = this.get(id);
    let path: string | null = null;
    if (entry && entry.parent !== null && entry.name !== null) {
      const folder = this.path(entry.parent);
      if (folder !== null) {
        const file = entry.object === 'folder' ? entry.name : `${entry.name}.md`;
        path = folder === '' ? file : `${folder}/${file}`;
      }
    }
    this.#paths.set(id, path);
    return path;
  }

  lookup(path: string): string | undefined {
    const live = this[LIVE];
    if (live) return live.lookup(path);
    if (path === '') return ROOT_FOLDER_ID;
    const { children } = this.#index();
    let folder = ROOT_FOLDER_ID;
    const segments = path.split('/');
    for (let i = 0; i < segments.length; i++) {
      const segment = foldName(segments[i] as string);
      const entry = children.get(folder)?.get(segment);
      if (!entry) return undefined;
      if (i === segments.length - 1) return entry.id;
      if (entry.object !== 'folder') return undefined;
      folder = entry.id;
    }
    return undefined;
  }

  lookupNote(path: string): string | undefined {
    const id = this.lookup(path);
    return id === undefined ? undefined : this.noteFor(id);
  }

  children(folder: string): NameEntry[] {
    const live = this[LIVE];
    if (live) return live.children(folder);
    const map = this.#index().children.get(folder);
    if (!map) return [];
    return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, e]) => e);
  }

  notes(): NameEntry[] {
    const live = this[LIVE];
    if (live) return live.notes();
    return this.#index().entries.filter((e) => e.object === 'note' && e.parent !== null);
  }

  unplacedNotes(): NameEntry[] {
    const live = this[LIVE];
    if (live) return live.unplacedNotes();
    return this.#index().entries.filter((e) => e.object === 'note' && e.parent === null);
  }

  folders(): NameEntry[] {
    const live = this[LIVE];
    if (live) return live.folders();
    return this.#index().entries.filter((e) => e.object === 'folder' && e.parent !== null);
  }

  links(): NameEntry[] {
    const live = this[LIVE];
    if (live) return live.links();
    return this.#index().entries.filter((e) => e.object === 'link' && e.parent !== null);
  }

  linksTo(note: string): NameEntry[] {
    const live = this[LIVE];
    if (live) return live.linksTo(note);
    return [...(this.#index().linksByTarget.get(note) ?? [])];
  }

  noteFor(id: string): string | undefined {
    const entry = this.get(id);
    if (!entry || entry.parent === null) return undefined;
    if (entry.object === 'note') return entry.id;
    if (entry.object !== 'link' || entry.target === undefined) return undefined;
    const target = this.get(entry.target);
    return target && target.object === 'note' && target.parent !== null ? target.id : undefined;
  }

  danglingByKey(key: string): string[] {
    const live = this[LIVE];
    if (live) return live.danglingByKey(key);
    return [...(this.#index().dangling.get(key) ?? [])];
  }

  entries(): NameEntry[] {
    const live = this[LIVE];
    if (live) return live.entries();
    return [...this.#index().entries];
  }

  #index(): Derived {
    if (this.#derived) return this.#derived;
    const entries: NameEntry[] = [];
    const aliases: NameEntry[] = [];
    const byId = new Map<string, NameEntry>();
    const children = new Map<string, Map<string, NameEntry>>();
    const dangling = new Map<string, NameEntry[]>();
    const linksByTarget = new Map<string, NameEntry[]>();
    const nameKeys = new Map<string, string[]>();
    const mergedFrom = new Map<string, string[]>();
    const links: NameEntry[] = [];
    const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
      const list = map.get(key);
      if (list) list.push(value);
      else map.set(key, [value]);
    };
    for (const [id, h] of this.#history.objects) {
      const v = lastAtOrBefore(h.versions, this.#seq, (x) => x.seq);
      if (!v) continue;
      const entry = toEntry(id, h.object, v);
      byId.set(id, entry);
      if (entry.into !== undefined) {
        aliases.push(entry);
        push(mergedFrom, entry.into, id);
        continue;
      }
      entries.push(entry);
      if (entry.name !== null) push(nameKeys, nameKeyOf(entry.name), id);
      if (entry.parent !== null && entry.name !== null) {
        let map = children.get(entry.parent);
        if (!map) children.set(entry.parent, (map = new Map()));
        map.set(entryKey(entry.object, entry.name), entry);
        if (entry.object === 'link' && entry.target !== undefined) links.push(entry);
      } else if (entry.object === 'note' && entry.name !== null) {
        push(dangling, normalizeDanglingKey(entry.name), entry);
      }
    }
    const danglingIds = new Map<string, string[]>();
    for (const [key, list] of dangling) {
      danglingIds.set(
        key,
        list.sort((a, b) => a.seq - b.seq).map((e) => e.id),
      );
    }
    this.#derived = {
      entries,
      aliases,
      byId,
      children,
      dangling: danglingIds,
      linksByTarget,
      nameKeys,
      mergedFrom,
    };
    // A link to an alias is a link to its survivor.
    for (const link of links) {
      push(linksByTarget, this.resolveAlias(link.target as string), link);
    }
    return this.#derived;
  }
}

interface HeadState {
  readonly object: ObjectKind;
  readonly parent: string | null;
  readonly name: string | null;
  readonly target?: string;
  readonly into?: string;
  /** The record that last changed it. */
  readonly seq: number;
}

const addTo = <K, V>(map: Map<K, Set<V>>, key: K, value: V): void => {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
};

const removeFrom = <K, V>(map: Map<K, Set<V>>, key: K, value: V): void => {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) map.delete(key);
};

const copySets = <K, V>(map: Map<K, Set<V>>): Map<K, Set<V>> =>
  new Map([...map].map(([k, v]) => [k, new Set(v)]));

/**
 * A name table you apply records to. Reads go to the current revision and
 * cost the same whatever the size of the table: its head indexes are kept up
 * to date as each record is applied. `snapshot()` and `asOf(seq)` give views
 * that later records do not change. Each record comes with a sequence number
 * from the caller (the server's mutation counter, or a client's local
 * sequence), strictly increasing.
 */
export class NameTable implements NameView {
  #history: History = { objects: new Map(), seqs: [], ids: [] };
  #head = new Map<string, HeadState>();
  /** Placed objects by folder and entry key, at the head. */
  #entries = new Map<string, Map<string, string>>();
  /** Unplaced notes by dangling key, at the head. */
  #dangling = new Map<string, Set<string>>();
  /** Placed links by their target as recorded, at the head. */
  #linksByTarget = new Map<string, Set<string>>();
  /** Aliases by the id they were merged into. */
  #mergedFrom = new Map<string, Set<string>>();
  /** Objects other than aliases by `normalizeDanglingKey` of their name (built on first use). */
  #nameKeys: Map<string, Set<string>> | null = null;
  /** Each object's place in order of first appearance. */
  #order = new Map<string, number>();
  #nextOrder = 0;
  #paths = new Map<string, string | null>();
  #revision = 0;
  #current: NameSnapshot | null = null;
  /** Recent `asOf` snapshots and former current ones, by revision. */
  #past = new Map<number, NameSnapshot>();
  /** While `tryApply` runs: what to undo, newest last. */
  #journal: { id: string; previous: HeadState | undefined }[] | null = null;

  /** Replays `records`, numbered 1, 2, 3, ... unless they carry their own `seq`. Throws on a rejection. */
  static fromRecords(records: Iterable<NameRecord & { seq?: number }>): NameTable {
    const table = new NameTable();
    let n = 0;
    for (const record of records) {
      n++;
      const result = table.apply(record, record.seq ?? n);
      if (!result.ok) {
        throw new Error(`name record ${n} rejected: ${result.reason}`);
      }
    }
    return table;
  }

  get revision(): number {
    return this.#revision;
  }

  /** As `NameSnapshot.lineage`: shared by this table and all its snapshots, never by a copy. */
  get lineage(): object {
    return this.#history;
  }

  /** True when a record was applied with exactly this seq (0, the empty table, always is). */
  hasRevision(seq: number): boolean {
    if (seq === 0) return true;
    const seqs = this.#history.seqs;
    const i = countAtOrBefore(seqs, seq, identity);
    return i > 0 && seqs[i - 1] === seq;
  }

  /** An independent table with the same records and revision (applying to one never changes the other). */
  clone(): NameTable {
    const t = new NameTable();
    const objects = new Map<string, { object: ObjectKind; versions: Version[] }>();
    for (const [id, h] of this.#history.objects) {
      objects.set(id, { object: h.object, versions: [...h.versions] });
    }
    t.#history = { objects, seqs: [...this.#history.seqs], ids: [...this.#history.ids] };
    t.#head = new Map(this.#head);
    t.#entries = new Map([...this.#entries].map(([k, v]) => [k, new Map(v)]));
    t.#dangling = copySets(this.#dangling);
    t.#linksByTarget = copySets(this.#linksByTarget);
    t.#mergedFrom = copySets(this.#mergedFrom);
    t.#nameKeys = this.#nameKeys ? copySets(this.#nameKeys) : null;
    t.#order = new Map(this.#order);
    t.#nextOrder = this.#nextOrder;
    t.#revision = this.#revision;
    return t;
  }

  /** Checks a record without applying it. */
  check(record: NameRecord, seq: number): ApplyResult {
    const rejection = this.#check(record, seq);
    return rejection ? { ok: false, ...rejection } : { ok: true, revision: seq };
  }

  /**
   * Checks that `records` apply in order, numbered from `firstSeq`, without
   * changing the table: they are applied and then undone. Returns the first
   * refusal with its index, or ok.
   */
  tryApply(
    records: readonly NameRecord[],
    firstSeq: number,
  ): { ok: true } | { ok: false; index: number; rejection: NameRejection } {
    if (this.#journal) throw new Error('tryApply does not nest');
    const revision = this.#revision;
    const current = this.#current;
    const journal: { id: string; previous: HeadState | undefined }[] = [];
    this.#journal = journal;
    try {
      for (let i = 0; i < records.length; i++) {
        const result = this.apply(records[i] as NameRecord, firstSeq + i);
        if (!result.ok) {
          const rejection = { ...result } as Partial<typeof result>;
          delete rejection.ok;
          return { ok: false, index: i, rejection: rejection as NameRejection };
        }
      }
      return { ok: true };
    } finally {
      this.#journal = null;
      for (let i = journal.length - 1; i >= 0; i--) {
        const { id, previous } = journal[i] as (typeof journal)[number];
        this.#unindex(id, this.#head.get(id) as HeadState);
        if (previous) {
          this.#head.set(id, previous);
          this.#indexState(id, previous);
        } else {
          this.#head.delete(id);
          this.#order.delete(id);
        }
        const h = this.#history.objects.get(id);
        h?.versions.pop();
        if (h && h.versions.length === 0) this.#history.objects.delete(id);
        this.#history.seqs.pop();
        this.#history.ids.pop();
      }
      this.#revision = revision;
      this.#paths.clear();
      if (journal.length > 0) {
        if (this.#current) this.#current[LIVE] = null;
        this.#current = current;
        if (current) current[LIVE] = this;
      }
    }
  }

  /**
   * Applies a record, or refuses it and changes nothing. A `parent` that is
   * an alias is taken as its survivor: a record made before a merge (queued
   * offline, say) lands in the folder that remains, and the table stores the
   * survivor as the parent.
   */
  apply(record: NameRecord, seq: number): ApplyResult {
    const rejection = this.#check(record, seq);
    if (rejection) return { ok: false, ...rejection };

    const { id, object, name } = record;
    const parent = record.parent === null ? null : this.#resolveHead(record.parent);
    const old = this.#head.get(id);
    this.#journal?.push({ id, previous: old });
    if (old) this.#unindex(id, old);
    const state: { -readonly [K in keyof HeadState]: HeadState[K] } = { object, parent, name, seq };
    const version: { -readonly [K in keyof Version]: Version[K] } = { seq, parent, name };
    if (object === 'link') {
      state.target = record.target as string;
      version.target = record.target as string;
    }
    if (record.op === 'merge') {
      state.into = record.into as string;
      version.into = record.into as string;
    }
    this.#head.set(id, state);
    if (!this.#order.has(id)) this.#order.set(id, this.#nextOrder++);
    this.#indexState(id, state);
    const h = this.#history.objects.get(id);
    if (h) h.versions.push(version);
    else this.#history.objects.set(id, { object, versions: [version] });
    this.#history.seqs.push(seq);
    this.#history.ids.push(id);
    this.#revision = seq;
    this.#paths.clear();
    if (this.#current) {
      const former = this.#current;
      former[LIVE] = null;
      this.#current = null;
      // `asOf` that revision gives the same view, with whatever was cached on it.
      if (!this.#journal) this.#remember(former);
    }
    return { ok: true, revision: seq };
  }

  #remember(s: NameSnapshot): void {
    this.#past.delete(s.revision);
    if (this.#past.size >= 4) this.#past.delete(this.#past.keys().next().value as number);
    this.#past.set(s.revision, s);
  }

  #indexState(id: string, s: HeadState): void {
    if (s.into !== undefined) {
      addTo(this.#mergedFrom, s.into, id);
      return;
    }
    if (s.name !== null && this.#nameKeys) addTo(this.#nameKeys, nameKeyOf(s.name), id);
    if (s.parent !== null && s.name !== null) {
      let map = this.#entries.get(s.parent);
      if (!map) this.#entries.set(s.parent, (map = new Map()));
      map.set(entryKey(s.object, s.name), id);
      if (s.object === 'link' && s.target !== undefined) addTo(this.#linksByTarget, s.target, id);
    } else if (s.object === 'note' && s.name !== null) {
      addTo(this.#dangling, normalizeDanglingKey(s.name), id);
    }
  }

  #unindex(id: string, s: HeadState): void {
    if (s.into !== undefined) {
      removeFrom(this.#mergedFrom, s.into, id);
      return;
    }
    if (s.name !== null && this.#nameKeys) removeFrom(this.#nameKeys, nameKeyOf(s.name), id);
    if (s.parent !== null && s.name !== null) {
      const map = this.#entries.get(s.parent);
      const key = entryKey(s.object, s.name);
      if (map?.get(key) === id) {
        map.delete(key);
        if (map.size === 0) this.#entries.delete(s.parent);
      }
      if (s.object === 'link' && s.target !== undefined) {
        removeFrom(this.#linksByTarget, s.target, id);
      }
    } else if (s.object === 'note' && s.name !== null) {
      removeFrom(this.#dangling, normalizeDanglingKey(s.name), id);
    }
  }

  /** The table as of `seq`: every applied record numbered at or below it. */
  asOf(seq: number): NameSnapshot {
    if (seq >= this.#revision) return this.snapshot();
    const revision = lastAtOrBefore(this.#history.seqs, seq, identity) ?? 0;
    if (revision === this.#revision) return this.snapshot();
    let s = this.#past.get(revision);
    if (!s) {
      s = new NameSnapshot(this.#history, revision);
      this.#remember(s);
    }
    return s;
  }

  snapshot(): NameSnapshot {
    if (!this.#current) {
      const s = new NameSnapshot(this.#history, this.#revision);
      if (!this.#journal) s[LIVE] = this;
      this.#current = s;
    }
    return this.#current;
  }

  // --- Reads at the head, from the live indexes.

  #entry(id: string): NameEntry | undefined {
    if (id === ROOT_FOLDER_ID) return ROOT_ENTRY;
    const s = this.#head.get(id);
    return s ? toEntry(id, s.object, s) : undefined;
  }

  get(id: string): NameEntry | undefined {
    return this.#entry(this.resolveAlias(id));
  }

  resolveAlias(id: string): string {
    return this.#resolveHead(id);
  }

  isAlias(id: string): boolean {
    return this.#head.get(id)?.into !== undefined;
  }

  aliases(): NameEntry[] {
    const out: NameEntry[] = [];
    for (const [id, s] of this.#head) if (s.into !== undefined) out.push(toEntry(id, s.object, s));
    return out;
  }

  path(id: string): string | null {
    if (id === ROOT_FOLDER_ID) return '';
    const cached = this.#paths.get(id);
    if (cached !== undefined) return cached;
    const entry = this.get(id);
    let path: string | null = null;
    if (entry && entry.parent !== null && entry.name !== null) {
      const folder = this.path(entry.parent);
      if (folder !== null) {
        const file = entry.object === 'folder' ? entry.name : `${entry.name}.md`;
        path = folder === '' ? file : `${folder}/${file}`;
      }
    }
    this.#paths.set(id, path);
    return path;
  }

  lookup(path: string): string | undefined {
    if (path === '') return ROOT_FOLDER_ID;
    let folder = ROOT_FOLDER_ID;
    const segments = path.split('/');
    for (let i = 0; i < segments.length; i++) {
      const id = this.#entries.get(folder)?.get(foldName(segments[i] as string));
      if (id === undefined) return undefined;
      if (i === segments.length - 1) return id;
      if (this.#head.get(id)?.object !== 'folder') return undefined;
      folder = id;
    }
    return undefined;
  }

  lookupNote(path: string): string | undefined {
    const id = this.lookup(path);
    return id === undefined ? undefined : this.noteFor(id);
  }

  children(folder: string): NameEntry[] {
    const map = this.#entries.get(folder);
    if (!map) return [];
    return [...map.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([, id]) => this.#entry(id) as NameEntry);
  }

  #filtered(keep: (s: HeadState) => boolean): NameEntry[] {
    const out: NameEntry[] = [];
    for (const [id, s] of this.#head) {
      if (s.into === undefined && keep(s)) out.push(toEntry(id, s.object, s));
    }
    return out;
  }

  notes(): NameEntry[] {
    return this.#filtered((s) => s.object === 'note' && s.parent !== null);
  }
  unplacedNotes(): NameEntry[] {
    return this.#filtered((s) => s.object === 'note' && s.parent === null);
  }
  folders(): NameEntry[] {
    return this.#filtered((s) => s.object === 'folder' && s.parent !== null);
  }
  links(): NameEntry[] {
    return this.#filtered((s) => s.object === 'link' && s.parent !== null);
  }
  entries(): NameEntry[] {
    return this.#filtered(() => true);
  }

  /** As `NameSnapshot.aliasesOf`, at the head. */
  aliasesOf(id: string): string[] {
    const out: string[] = [];
    const stack = [id];
    while (stack.length > 0) {
      for (const a of this.#mergedFrom.get(stack.pop() as string) ?? []) {
        out.push(a);
        stack.push(a);
      }
    }
    return out;
  }

  /** As `NameSnapshot.withNameKey`, at the head. */
  withNameKey(key: string): string[] {
    if (!this.#nameKeys) {
      // Built on first use, then kept up to date.
      this.#nameKeys = new Map();
      for (const [id, st] of this.#head) {
        if (st.into === undefined && st.name !== null)
          addTo(this.#nameKeys, nameKeyOf(st.name), id);
      }
    }
    const set = this.#nameKeys.get(key);
    if (!set) return [];
    return [...set].sort((a, b) => (this.#order.get(a) as number) - (this.#order.get(b) as number));
  }

  /** As `NameSnapshot.changedSince`, at the head. */
  changedSince(revision: number): string[] {
    return this.snapshot().changedSince(revision);
  }

  linksTo(note: string): NameEntry[] {
    if (this.#head.get(note)?.into !== undefined) return [];
    const ids = new Set(this.#linksByTarget.get(note) ?? []);
    for (const alias of this.aliasesOf(note)) {
      for (const l of this.#linksByTarget.get(alias) ?? []) ids.add(l);
    }
    return [...ids]
      .sort((a, b) => (this.#order.get(a) as number) - (this.#order.get(b) as number))
      .map((id) => this.#entry(id) as NameEntry);
  }

  noteFor(id: string): string | undefined {
    const entry = this.get(id);
    if (!entry || entry.parent === null) return undefined;
    if (entry.object === 'note') return entry.id;
    if (entry.object !== 'link' || entry.target === undefined) return undefined;
    const target = this.get(entry.target);
    return target && target.object === 'note' && target.parent !== null ? target.id : undefined;
  }

  danglingByKey(key: string): string[] {
    const set = this.#dangling.get(key);
    if (!set) return [];
    return [...set].sort(
      (a, b) => (this.#head.get(a) as HeadState).seq - (this.#head.get(b) as HeadState).seq,
    );
  }

  /** The id an alias resolves to at the head. */
  #resolveHead(id: string): string {
    let current = id;
    for (let i = 0; i <= this.#head.size; i++) {
      const into = this.#head.get(current)?.into;
      if (into === undefined) return current;
      current = into;
    }
    return current;
  }

  #check(record: NameRecord, seq: number): NameRejection | null {
    if (!Number.isSafeInteger(seq) || seq <= this.#revision) {
      return { reason: 'out-of-order', revision: this.#revision };
    }
    const shape = shapeProblem(record);
    if (shape) return { reason: 'invalid-record', detail: shape };

    const { op, id, object, name } = record;
    const parent = record.parent === null ? null : this.#resolveHead(record.parent);
    const old = this.#head.get(id);
    const placed = old !== undefined && old.parent !== null;
    if (old && old.object !== object) {
      return { reason: 'invalid-record', detail: 'object kind differs from the existing object' };
    }
    if (old?.into !== undefined) return { reason: 'merged', into: old.into };
    if (op === 'merge') return this.#checkMerge(record, old);
    if (op === 'create') {
      if (old && !(object === 'note' && !placed)) return { reason: 'id-exists' };
    } else if (!placed) {
      return { reason: 'unknown-id' };
    }
    if (old && object === 'link' && op !== 'retarget' && op !== 'delete') {
      if (record.target !== old.target) {
        return { reason: 'invalid-record', detail: 'only a retarget changes a link target' };
      }
    }
    if (op === 'rename' && parent !== old?.parent) {
      return { reason: 'invalid-record', detail: 'a rename keeps the folder; use a move' };
    }
    if (op === 'retarget' && (parent !== old?.parent || name !== old?.name)) {
      return { reason: 'invalid-record', detail: 'a retarget keeps the folder and name' };
    }

    if (name !== null) {
      const problem = parent === null ? validateDanglingName(name) : validateName(name);
      if (problem) return { reason: 'invalid-name', problem };
    }
    if (object === 'link' && !isLinkTarget(record.target)) {
      return { reason: 'invalid-target', target: String(record.target) };
    }

    if (parent !== null && name !== null) {
      if (parent !== ROOT_FOLDER_ID) {
        const p = this.#head.get(parent);
        if (!p || p.object !== 'folder' || p.parent === null) {
          return { reason: 'missing-parent', parent };
        }
      }
      if (object === 'folder') {
        // Walk up from the new parent: meeting the folder itself is a cycle.
        for (let f: string | null = parent; f !== null && f !== ROOT_FOLDER_ID;) {
          if (f === id) return { reason: 'cycle' };
          f = this.#head.get(f)?.parent ?? null;
        }
      }
      const holder = this.#entries.get(parent)?.get(entryKey(object, name));
      if (holder !== undefined && holder !== id) {
        const other = this.#head.get(holder) as HeadState;
        return { reason: 'name-taken', existing: holder, object: other.object };
      }
    }

    if (op === 'delete' && object === 'folder' && (this.#entries.get(id)?.size ?? 0) > 0) {
      return { reason: 'folder-not-empty' };
    }
    return null;
  }

  #checkMerge(record: NameRecord, old: HeadState | undefined): NameRejection | null {
    const { id, object } = record;
    const into = record.into as string;
    // An id this table has never seen may be merged too: it becomes an alias
    // at once. That is how a server records a folder (or a dangling target)
    // another replica created with a name already taken: the replica's own
    // records naming the id then land in the survivor (`sync`, PLAN.md
    // section 4, "When two replicas disagree").
    if (into === id)
      return { reason: 'invalid-merge', detail: 'an object cannot merge into itself' };
    if (!old) {
      // fall through to the survivor checks
    } else if (object === 'folder') {
      if (old.parent === null) return { reason: 'unknown-id' };
      if ((this.#entries.get(id)?.size ?? 0) > 0) return { reason: 'folder-not-empty' };
    } else if (old.parent !== null) {
      return { reason: 'invalid-merge', detail: 'a placed note cannot be merged' };
    }
    if (into === ROOT_FOLDER_ID) return null; // a folder: the shape check says so
    const survivor = this.#head.get(into);
    if (!survivor) return { reason: 'invalid-merge', detail: 'merging into an unknown object' };
    if (survivor.object !== object) {
      return { reason: 'invalid-merge', detail: 'merging into an object of another kind' };
    }
    if (survivor.into !== undefined) {
      return { reason: 'invalid-merge', detail: 'merging into an alias' };
    }
    if (object === 'folder' && survivor.parent === null) {
      return { reason: 'invalid-merge', detail: 'merging into a deleted folder' };
    }
    return null;
  }
}

const OPS = new Set(['create', 'rename', 'move', 'retarget', 'delete', 'merge']);

/**
 * What is wrong with a record on its own, without a table, or null: its shape
 * (as `NameTable.apply` checks it), its name (`validateName` when placed,
 * `validateDanglingName` for an unplaced note) and a link's target. Stores
 * check every name entry with it, so each accepts exactly the records a table
 * can read; whether a record fits the table is only known on replay.
 */
export function nameRecordProblem(record: NameRecord): string | null {
  const shape = shapeProblem(record);
  if (shape) return shape;
  if (record.name !== null) {
    const problem =
      record.parent === null ? validateDanglingName(record.name) : validateName(record.name);
    if (problem) return `invalid name (${problem})`;
  }
  if (record.object === 'link' && !isLinkTarget(record.target)) {
    return 'a link target must be a note id';
  }
  return null;
}

/** What is malformed about a record on its own, without the table, or null. */
function shapeProblem(r: NameRecord): string | null {
  if (typeof r !== 'object' || r === null) return 'not a record';
  if (!OPS.has(r.op)) return 'unknown op';
  if (r.id === ROOT_FOLDER_ID) return 'the root folder has no name records';
  const kind = typeof r.id === 'string' ? idKind(r.id) : null;
  if (kind === null) return 'malformed id';
  if (kind !== r.object) return 'id prefix does not match the object kind';
  if (r.parent !== null && typeof r.parent !== 'string') return 'parent must be an id or null';
  if (r.name !== null && typeof r.name !== 'string') return 'name must be a string or null';
  if (r.op === 'merge') {
    if (r.object === 'link') return 'a link cannot be merged';
    if (r.parent !== null || r.name !== null) return 'a merge leaves no folder and no name';
    if (r.target !== undefined) return 'only a link has a target';
    if (typeof r.into !== 'string' || idKind(r.into) !== r.object) {
      return 'a merge needs `into`, an id of the same kind';
    }
    return null;
  }
  if (r.into !== undefined) return 'only a merge has `into`';
  if (r.parent !== null && r.name === null) return 'a placed object needs a name';
  if (r.object === 'note') {
    if (r.name === null) return 'a note always has a name';
  } else if (r.parent === null && r.name !== null) {
    return 'a deleted folder or link has no name';
  }
  if (r.object === 'link') {
    if (r.target === undefined) return 'a link record needs a target';
  } else if (r.target !== undefined) {
    return 'only a link has a target';
  }
  if (r.op === 'delete' && r.parent !== null) return 'a delete leaves the object without a folder';
  if (r.op !== 'delete' && r.parent === null && !(r.op === 'create' && r.object === 'note')) {
    return 'only a delete, or creating a dangling note, leaves the parent empty';
  }
  if (r.op === 'retarget' && r.object !== 'link') return 'only a link can be retargeted';
  return null;
}

/** The outcome of `ensureFolders`. */
export type EnsureFoldersResult =
  | {
      ok: true;
      /** The id of the folder at the path (existing or new). */
      folder: string;
      /** Create records for the folders that are missing, outermost first. Empty if none. */
      records: NameRecord[];
    }
  | {
      ok: false;
      /** The path prefix where it failed. */
      at: string;
      rejection: NameRejection;
    };

/**
 * The name records that create every missing folder on `folderPath` (`a/b/c`,
 * or `` for the root). Existing folders are matched case-insensitively. Fails
 * if a segment is not a valid name or is taken by a note or link.
 */
export function ensureFolders(
  view: NameView,
  folderPath: string,
  newId: IdGenerator,
): EnsureFoldersResult {
  const records: NameRecord[] = [];
  let folder = ROOT_FOLDER_ID;
  let creating = false;
  if (folderPath === '') return { ok: true, folder, records };
  const segments = folderPath.split('/');
  let at = '';
  for (const segment of segments) {
    at = at === '' ? segment : `${at}/${segment}`;
    const problem = validateName(segment);
    if (problem) return { ok: false, at, rejection: { reason: 'invalid-name', problem } };
    if (!creating) {
      const key = foldName(segment);
      const existing = view
        .children(folder)
        .find((e) => entryKey(e.object, e.name as string) === key);
      if (existing && existing.object === 'folder') {
        folder = existing.id;
        continue;
      }
      if (existing) {
        return {
          ok: false,
          at,
          rejection: { reason: 'name-taken', existing: existing.id, object: existing.object },
        };
      }
      creating = true;
    }
    const id = newId('folder');
    records.push(createFolderRecord(id, folder, segment));
    folder = id;
  }
  return { ok: true, folder, records };
}

/**
 * The notes whose path may differ because the objects `changed` did: those
 * of them that are notes, and every note inside a changed folder (at `view`).
 */
export function affectedNotes(view: NameView, changed: readonly string[]): Set<string> {
  const out = new Set<string>();
  const stack: string[] = [];
  for (const id of changed) {
    const e = view.get(id);
    if (!e) continue;
    if (e.object === 'note') out.add(id);
    else if (e.object === 'folder' && e.id === id) stack.push(id);
  }
  while (stack.length > 0) {
    for (const child of view.children(stack.pop() as string)) {
      if (child.object === 'note') out.add(child.id);
      else if (child.object === 'folder') stack.push(child.id);
    }
  }
  return out;
}
