// Storage interfaces, version 2: keyed by permanent id (PLAN.md sections 4 and
// 9; "Identity: permanent ids and names").
//
// Storage is defined as operations, never SQL, so that each database can
// implement it: SQLite in offline clients (packages/sqlite-store), Postgres on
// the server (packages/pg-store), and the in-memory reference here
// (./memory.ts). Every implementation must pass the same conformance suite
// (./conformance.testing.ts).
//
// Every method returns `Awaitable<T>`: SQLite answers synchronously, Postgres
// asynchronously. Callers always `await`.
//
// Two groups of data, treated differently (PLAN.md section 2):
// - Original data: the event log (events and name entries), change records,
//   the names-revision history (`NameStore`) and durable meta. An offline
//   client keeps them in `events.sqlite`. Never deleted.
// - Derived data: notes, links, sections, postings, scores, the fold cursor
//   and index meta. An offline client keeps them in `index.sqlite`. Always
//   rebuildable: `Stores.resetIndex()` deletes it all.
//
// Identity. Every item, note, link, section and score is keyed by a permanent
// id (`names.isNoteId`: `n_` and 16 base-32 characters). A dangling link
// target is a note too (one with no folder), so every scored item is a note
// id. Paths are names, kept in the name table (`names.NameTable`), which is
// derived from the name entries in the event log. Nothing here ever moves a
// score or renames a key: a rename changes a name, never an id.

import type { AnalyzerOptions } from '../keyword/analyze.js';
import type { FieldValues } from '../keyword/document.js';
import type { IndexStatistics } from '../keyword/memory-index.js';
import type { Awaitable, PostingsSource } from '../keyword/search.js';
import type { FolderRole } from '../markdown/roles.js';
import type { NameRecord } from '../names/records.js';
import type { EventKind } from '../timescore/kinds.js';
import type { LogScore } from '../timescore/timescore.js';
import type { ItemScores } from '../timescore/events.js';

export type { Awaitable } from '../keyword/search.js';
export type { NameRecord } from '../names/records.js';

/** A note's permanent id (`names.isNoteId`). Plain strings, named for documentation. */
export type NoteId = string;
/** A folder's permanent id, or `f_root` (`names.isFolderId`). */
export type FolderId = string;
/** Any object's id: a note, folder or link (`names.isObjectId`). */
export type ObjectId = string;

// ---------------------------------------------------------------------------
// The event log

/** An event to append: an interaction with a note. Every event is worth 1 when folded. */
export interface EventInput {
  /** Globally unique. Appending an id the log already has is a no-op (sync dedup). */
  readonly id: string;
  readonly kind: EventKind;
  /** The note's id (a dangling target is a note too). Must satisfy `names.isNoteId`. */
  readonly item: NoteId;
  /** Unix seconds, an integer: when the interaction happened. Never in the future. */
  readonly time: number;
  /** The client that recorded it. */
  readonly client: string;
}

/**
 * Where a name entry stands (PLAN.md section 4, "Sequencing" and "Details
 * settled after mapping the code"):
 *
 * - `pending`: made here and not yet accepted by a server. A brain with no
 *   server keeps every entry pending forever; that is its normal state.
 * - `accepted`: the server took it and stamped it with `mutation`. On the
 *   server every entry is accepted; a copy appends the server's entries as
 *   accepted, and settles its own pending ones when the server answers.
 * - `rejected`: the server refused it (`reason`). Kept, never replayed.
 */
export type NameState = 'pending' | 'accepted' | 'rejected';

/**
 * Why a server refused a name entry or a sync op (`sync.SyncOpResult.reason`).
 *
 * - `name-taken`: the name is used in that folder (compared case-insensitively
 *   and NFC-normalized); the client takes the server's name.
 * - `cycle`: a folder would move inside itself.
 * - `claimed`: a dangling target another replica already placed.
 * - `source-immutable`: a write to a `source` note that exists.
 * - `excluded`: the name or text is in excluded territory.
 * - `depends-on-rejected`: an op on an object an earlier rejected op made.
 * - `invalid`: anything else the name table refuses (an unknown id, a missing
 *   folder, a non-empty folder deleted, a malformed record). Not in the plan's
 *   list; added so that every refusal has a reason.
 */
export type RejectReason =
  | 'name-taken'
  | 'cycle'
  | 'claimed'
  | 'source-immutable'
  | 'excluded'
  | 'depends-on-rejected'
  | 'invalid';

export const REJECT_REASONS: readonly RejectReason[] = Object.freeze([
  'name-taken',
  'cycle',
  'claimed',
  'source-immutable',
  'excluded',
  'depends-on-rejected',
  'invalid',
]);

/**
 * A name entry to append: one name record (create, rename, move, retarget,
 * delete or merge of a note, folder or link) wrapped like every log entry
 * with its own record id, time and client. Name entries replace version 1's
 * rename records. They never touch scores.
 */
export interface NameInput {
  /** The record id: globally unique, shared with events (one id space). Appending an id already stored is a no-op. */
  readonly id: string;
  readonly kind: 'name';
  /** What happened, with the object's whole new state (`names.NameRecord`). */
  readonly record: NameRecord;
  /** Unix seconds, an integer. Never in the future. Informational: order comes from counters, never from this. */
  readonly time: number;
  readonly client: string;
  /**
   * The server's mutation number, when the entry is already accepted (an
   * entry received from the server, or the server's own log). Absent or null:
   * pending. A positive integer.
   */
  readonly mutation?: number | null;
}

/** Anything the event log holds. Events and name entries share one id space and one sequence. */
export type LogInput = EventInput | NameInput;

/** `kind` of a log entry: an event kind, or `'name'`. */
export type LogKind = EventKind | 'name';

export type StoredEvent = EventInput & { readonly seq: number };

/**
 * A stored name entry. `seq` is its local arrival order, which for a pending
 * entry is its place in the local queue (its "local sequence").
 */
export interface StoredName {
  readonly seq: number;
  readonly id: string;
  readonly kind: 'name';
  readonly record: NameRecord;
  readonly time: number;
  readonly client: string;
  readonly state: NameState;
  /** Set once accepted; null otherwise. */
  readonly mutation: number | null;
  /** Set once rejected; null otherwise. */
  readonly reason: RejectReason | null;
}

/** A stored log entry: the input plus `seq`, its local arrival order (1, 2, …). */
export type LogEntry = StoredEvent | StoredName;

export interface AppendOptions {
  /**
   * "Now" in Unix seconds for the future-entry check. Default: the stores'
   * clock (`StoresOptions.now`, else the system clock).
   */
  readonly now?: number;
}

export interface AppendResult {
  /** Entries newly stored. */
  readonly appended: number;
  /** Entries skipped because their id was already stored (or repeated in the batch). */
  readonly duplicates: number;
}

/**
 * The server's answer for one pending name entry (`EventLog.settleNames`).
 * An accepted entry may come back with the record the server applied in
 * place of the one sent (a new note renamed `name.conflict-…` on a clash, or
 * a parent that was merged); it then replaces the stored record.
 */
export type NameSettlement =
  | {
      readonly id: string;
      readonly state: 'accepted';
      readonly mutation: number;
      readonly record?: NameRecord;
    }
  | { readonly id: string; readonly state: 'rejected'; readonly reason: RejectReason };

export interface SettleResult {
  /** Pending entries that changed state. */
  readonly settled: number;
  /** Settlements for ids not stored, or for entries already accepted or rejected (left unchanged). */
  readonly ignored: number;
}

/** Filters for `EventLog.names`. */
export interface NamesFilter {
  /** Only accepted entries with `mutation > afterMutation` (pending ones are then left out unless `pending`). */
  readonly afterMutation?: number;
  /** Only accepted entries with `mutation <= throughMutation` (pending ones are then left out unless `pending`). */
  readonly throughMutation?: number;
  /**
   * Include pending entries. Default: true, unless a mutation bound is given
   * (a bound speaks of the server's order, which pending entries are not in).
   */
  readonly pending?: boolean;
}

/** A commit's record in the change log (PLAN.md section 4, "The change log"). */
export interface ChangeInput {
  /** Globally unique. Appending an id already stored is a no-op. */
  readonly id: string;
  /** Unix seconds, an integer. Never in the future. */
  readonly time: number;
  readonly client: string;
  /** The commit message, or null when none was given. */
  readonly message: string | null;
  /**
   * The operation tag: the message's first word when it is one of the
   * configured op names, else null. Compute it with `changeOp(message, ops)`.
   */
  readonly op: string | null;
  /** The notes the change touched, by id. Stored deduplicated and sorted. */
  readonly notes: readonly NoteId[];
  /**
   * For a change that kept a sync conflict copy: the id of the note the copy
   * belongs to (PLAN.md section 4: a conflict copy records the id of its
   * original in its change record). Absent or null otherwise; stored as null.
   */
  readonly conflictOf?: NoteId | null;
}

export type ChangeRecord = Omit<ChangeInput, 'conflictOf'> & {
  readonly seq: number;
  readonly conflictOf: NoteId | null;
};

/** Filters for `EventLog.changes`. All given filters must hold. */
export interface ChangeFilter {
  /** Only changes that touched this note. */
  readonly note?: NoteId;
  /** Only changes with this op. */
  readonly op?: string;
  /** Only changes with `time >= since`. */
  readonly since?: number;
  /** Only changes with `time < until` (half-open, like `since`/`until` in most logs). */
  readonly until?: number;
  /** At most this many records. */
  readonly limit?: number;
}

/**
 * The event log: original data, append-only. Every write validates all its
 * input first and then stores it in one transaction, so a batch is stored
 * whole or not at all. The one change to a stored entry is a pending name
 * entry settling once (`settleNames`).
 */
export interface EventLog {
  /**
   * Appends events and name entries in one transaction, in the given order.
   * Ids already stored (or repeated earlier in the batch) are skipped, even
   * when the stored entry is pending and the new one carries a mutation
   * (settle it with `settleNames` instead). Throws, storing nothing, if any
   * entry is invalid (`InvalidEventError`: an event via
   * `timescore.assertValidEvent` and a note-id item, a name entry via
   * `names.nameRecordProblem`) or dated after `now` (`FutureEventError`).
   */
  append(entries: readonly LogInput[], options?: AppendOptions): Awaitable<AppendResult>;
  /** Entries with `seq > cursor`, in seq order; at most `limit` of them. */
  readAfter(cursor: number, options?: { readonly limit?: number }): Awaitable<LogEntry[]>;
  /**
   * Name entries in replay order (PLAN.md section 4): accepted entries by
   * mutation number (ties by seq), then pending entries by seq. Rejected
   * entries are left out. See `NamesFilter`.
   */
  names(filter?: NamesFilter): Awaitable<StoredName[]>;
  /**
   * Settles pending name entries in one transaction: accepted (with the
   * server's mutation, and the record it applied if given) or rejected (with
   * a reason). Entries not pending are left unchanged. Throws a RangeError,
   * changing nothing, for a malformed settlement.
   */
  settleNames(settlements: readonly NameSettlement[]): Awaitable<SettleResult>;
  /**
   * Every accepted name entry becomes pending again, in one transaction: its
   * record is kept, its mutation forgotten. Rejected entries stay rejected.
   * For a copy that starts over with a server (`Engine.resetSync`): its names
   * are then sent again, and settled by whatever server answers. Returns how
   * many changed. Optional: a store that is never a syncing copy (the
   * server's) may leave it out.
   */
  unsettleNames?(): Awaitable<number>;
  /** The highest seq stored, or 0 for an empty log. */
  lastSeq(): Awaitable<number>;
  /** How many entries of each kind are stored (every kind present, 0 when none). */
  countByKind(): Awaitable<Record<LogKind, number>>;

  /** Appends change records in one transaction; ids already stored are skipped. */
  appendChanges(changes: readonly ChangeInput[], options?: AppendOptions): Awaitable<AppendResult>;
  /** Change records matching `filter`, newest first (time descending, then seq descending). */
  changes(filter?: ChangeFilter): Awaitable<ChangeRecord[]>;
}

// ---------------------------------------------------------------------------
// Names: the local names-revision history

/**
 * One step of the names-revision history: `record` (from the log entry
 * `entry`) applied on top of revision `parent`. Revision 0 is the empty table.
 */
export interface NameRevision {
  /** A positive integer, greater than every revision stored before it. Never reused. */
  readonly revision: number;
  /** The revision this one applies to: 0 or a stored revision smaller than `revision`. */
  readonly parent: number;
  /** The id of the log entry the record came from. */
  readonly entry: string;
  readonly record: NameRecord;
}

/** `NameStore.advance`: new revisions and the new head, checked against the old head. */
export interface NameAdvance {
  /** The head the update was computed from. Must equal the stored head. */
  readonly fromHead: number;
  /** New revisions, in increasing order; each parent is 0, stored, or earlier in this list. */
  readonly revisions: readonly NameRevision[];
  /** The new head: 0, a stored revision, or one of `revisions`. */
  readonly head: number;
}

/**
 * The local names-revision history (PLAN.md section 4, "Replay order on a
 * syncing client"). Original data: kept with the event log, never cleared by
 * `resetIndex`, so a working folder rendered at any revision can always be
 * read back.
 *
 * The effective name table is the replay of `EventLog.names()` (accepted by
 * mutation, then pending by seq), keeping the records that apply. Each change
 * to it is a new revision. Usually that is one record on top of the head; when
 * a sync puts another replica's record ahead of a pending local one, the
 * replay is a new chain forking from the last revision both share, and every
 * record after the fork is a new revision. Revisions only ever grow, so a
 * revision a working folder recorded keeps meaning the table it was rendered
 * at. The revisions form a tree; the table at revision r is the chain of
 * parents from r back to 0, applied root first (`names.NameTable` with
 * seq = revision: revisions increase along every chain, so `asOf` works for
 * any ancestor). `refreshNames` (./names.ts) keeps the store in step with the
 * log; nothing else writes it.
 *
 * On the server the effective table is the accepted entries alone, in
 * mutation order, and the revision is the mutation number: the server reads
 * `EventLog.names()` and applies each record with seq = its mutation. It
 * needs no NameStore of its own.
 */
export interface NameStore {
  /** The current revision; 0 before any name. */
  head(): Awaitable<number>;
  /** One stored revision, or undefined. */
  get(revision: number): Awaitable<NameRevision | undefined>;
  /**
   * The chain ending at `revision` (default: the head), root first: every
   * revision whose record the table at `revision` applied. Empty for 0.
   * Throws a RangeError for a revision not stored.
   */
  chain(revision?: number): Awaitable<NameRevision[]>;
  /** Every stored revision with `revision > after`, in increasing order. */
  revisionsAfter(after: number): Awaitable<NameRevision[]>;
  /**
   * Stores `revisions` and sets the head, in one transaction. Throws
   * `NamesConflictError` (changing nothing) when the stored head is not
   * `fromHead`, and a RangeError for an invalid revision (not above every
   * stored one, a parent not stored or not smaller, a malformed record).
   */
  advance(update: NameAdvance): Awaitable<void>;
}

// ---------------------------------------------------------------------------
// Scores

/** Half-life lengths in seconds, by name (`timescore.HALF_LIVES` by default). */
export type HalfLives = Readonly<Record<string, number>>;

/** One step of a fold, applied in order by `ScoreStore.applyFold`. Nothing moves a score. */
export type ScoreOp =
  /** `L(item, kind, halfLife) = combine(L, logScore)`. */
  | {
      readonly type: 'add';
      readonly item: NoteId;
      readonly kind: EventKind;
      readonly halfLife: string;
      readonly logScore: LogScore;
    }
  /**
   * The burst rule's state (./burst.ts): the last counted time of
   * `(item, kind)` becomes the later of its stored value and `time`.
   */
  | {
      readonly type: 'last';
      readonly item: NoteId;
      readonly kind: EventKind;
      /** Unix seconds, an integer. */
      readonly time: number;
    };

/** A batch of folded contributions, applied atomically with the cursor. */
export interface FoldBatch {
  /** The cursor the batch was computed from. Must equal the stored cursor. */
  readonly fromCursor: number;
  /** The seq of the last log entry folded into the batch; the new cursor. */
  readonly toCursor: number;
  /** The half-lives the batch was computed with. Must equal the recorded ones, if any. */
  readonly halfLives: HalfLives;
  /**
   * The burst window the batch was computed with (./burst.ts), in seconds.
   * Absent or 0: off. Must equal the recorded one when scores are stored.
   */
  readonly burstWindow?: number;
  /**
   * Replace instead of add: in the same transaction, after checking the
   * cursor, delete every score and all burst state, then apply `ops` and
   * record this batch's half-lives and burst window (whatever was recorded
   * before). How a canonical refold commits atomically.
   */
  readonly reset?: boolean;
  readonly ops: readonly ScoreOp[];
}

export interface FoldState {
  /** The seq of the last log entry folded; 0 when nothing is folded. Name entries advance it too. */
  readonly cursor: number;
  /** The half-lives the stored scores were folded with; null before the first fold. */
  readonly halfLives: HalfLives | null;
  /**
   * The burst window the stored scores were folded with, in seconds. Present
   * only when the scores were folded with a window > 0; absent means 0 (off),
   * or nothing folded yet.
   */
  readonly burstWindow?: number;
}

/** The burst rule's state of some items: item → kind → last counted time. */
export type BurstState = Map<NoteId, Partial<Record<EventKind, number>>>;

/**
 * Derived TimeScore scores: one log score per (note id, kind, half-life),
 * unweighted. Weight them at read time with `timescore.weightedTotal`.
 * Normally written only by `foldPending`.
 */
export interface ScoreStore {
  foldState(): Awaitable<FoldState>;
  /** One item's scores, by half-life then kind; undefined when it has none. */
  getItem(item: NoteId): Awaitable<ItemScores<string> | undefined>;
  /** Every item's scores, keyed by item in sorted order. */
  getAll(): Awaitable<Map<NoteId, ItemScores<string>>>;
  /**
   * Applies `batch.ops` in order and sets the cursor to `batch.toCursor`, all
   * in one transaction. Throws `FoldConflictError` (changing nothing) if the
   * stored cursor is not `batch.fromCursor`, which is how two concurrent
   * folders avoid counting an entry twice; `HalfLifeMismatchError` if the
   * stored scores were folded with other half-lives; and a RangeError for an
   * invalid op (rolling back any ops already applied).
   */
  applyFold(batch: FoldBatch): Awaitable<void>;
  /**
   * The burst rule's state (the `'last'` ops applied so far) of the given
   * items; items without any are left out. Derived data, cleared with the scores.
   */
  burstState(items: readonly NoteId[]): Awaitable<BurstState>;
  /** Deletes every score and the burst state, sets the cursor to 0 and forgets the half-lives and burst window. */
  clear(): Awaitable<void>;
}

// ---------------------------------------------------------------------------
// Notes and links

/** Roles a stored note can have. Excluded files are never stored. */
export type NoteRole = Exclude<FolderRole, 'excluded'>;

/**
 * A placed note as indexed. Keyed by `id`. `path` is its current name as the
 * index pass last saw it (`NameView.path`), kept so lists can be ordered and
 * roles classified without the name table; the index pass rewrites it when
 * the note is renamed or moved.
 */
export interface NoteRecord {
  readonly id: NoteId;
  /** The current brain-relative path (`a/b/Note.md`), `/` separators. */
  readonly path: string;
  readonly title: string;
  /** `contentHash` of the stored form, for change detection and sync. */
  readonly contentHash: string;
  /** Modification time, Unix seconds (an integer). */
  readonly mtime: number;
  readonly role: NoteRole;
  /** For a `dated` note, or a `blog` post with a date in its path, the date (`YYYY-MM-DD`); otherwise null. */
  readonly date: string | null;
}

/** An outgoing `[[link]]` of a note: a note id from its stored form. */
export interface NoteLink {
  /** The linked note (resolved through aliases by the index pass). */
  readonly target: NoteId;
  /**
   * True when the target is unplaced (a dangling target or a deleted note)
   * as of the last index pass that wrote this note's links. The index pass
   * keeps it current: placing or unplacing a note rewrites its backlinkers'
   * links.
   */
  readonly dangling: boolean;
}

/** A dangling target with the number of notes linking to it. Its name is in the name table. */
export interface DanglingCount {
  readonly id: NoteId;
  /** How many notes link to it. */
  readonly count: number;
}

/** The notes table and the link graph. Derived from the stored text and the name table. */
export interface NoteStore {
  /** Inserts or replaces the note `note.id`. */
  upsertNote(note: NoteRecord): Awaitable<void>;
  /** Deletes the note and its outgoing links. Returns false if it was not stored. */
  removeNote(id: NoteId): Awaitable<boolean>;
  getNote(id: NoteId): Awaitable<NoteRecord | undefined>;
  /** Every note (of one role, if given), sorted by path, then id. */
  listNotes(filter?: { readonly role?: NoteRole }): Awaitable<NoteRecord[]>;
  /**
   * Replaces `source`'s outgoing links (deduplicated by target; when a target
   * repeats, the last entry's flag wins). Does not require the note to be stored.
   */
  replaceLinks(source: NoteId, links: readonly NoteLink[]): Awaitable<void>;
  /** `source`'s outgoing links, sorted by target. */
  linksFrom(source: NoteId): Awaitable<NoteLink[]>;
  /** The notes that link to `target`, sorted. */
  backlinks(target: NoteId): Awaitable<NoteId[]>;
  /** Every target linked with `dangling: true`, with the number of notes linking to it; most linked first, then by id. */
  danglingTargets(): Awaitable<DanglingCount[]>;
}

// ---------------------------------------------------------------------------
// The term index

/** A section to index. `markdown.Section` fits (its `index` is ignored). */
export interface SectionInput {
  /** The heading text; null for the preamble. Indexed as `''`. */
  readonly heading: string | null;
  readonly body: string;
  /** 1-based first and last lines, for display. Default 0. */
  readonly startLine?: number;
  readonly endLine?: number;
}

/**
 * A stored section. Sections are built from the note's visible text (its
 * stored form rendered at the current names), so a note that links to a
 * renamed note is reindexed.
 */
export interface StoredSection {
  /** `sectionId(note, index)` (`<note id>#<index>`): stable across rebuilds and renames. The hit id in search results. */
  readonly id: string;
  readonly note: NoteId;
  /** Position in the note's section list. */
  readonly index: number;
  /** The note's title (the same for every section of a note). */
  readonly title: string;
  readonly heading: string | null;
  readonly body: string;
  readonly startLine: number;
  readonly endLine: number;
  /** Field lengths in tokens. */
  readonly lengths: FieldValues;
}

export interface AnalyzerMismatch {
  /** What the stored index was built with. */
  readonly stored: AnalyzerOptions;
  /** What was asked for. */
  readonly requested: AnalyzerOptions;
}

/**
 * The keyword term index: sections, field lengths, and per-term per-field
 * frequencies and positions (never scores). It is a `keyword.PostingsSource`,
 * so `keyword.searchSource(terms, query)` ranks over it exactly as over a
 * `keyword.MemoryKeywordIndex` with the same content.
 */
export interface TermIndex extends PostingsSource {
  /**
   * The analyzer this index was built with, and uses for every write. Fixed
   * until `Stores.resetIndex({ analyzer })`.
   */
  readonly analyzer: AnalyzerOptions;
  /** Null when `requested` (defaults filled in) equals `analyzer`, else both. */
  analyzerMismatch(requested?: Partial<AnalyzerOptions>): AnalyzerMismatch | null;
  /** Replaces every section of the note, analyzing each with `analyzer`. */
  replaceSections(note: NoteId, title: string, sections: readonly SectionInput[]): Awaitable<void>;
  /** Deletes every section of the note. Returns false if it had none. */
  removeSections(note: NoteId): Awaitable<boolean>;
  getSection(id: string): Awaitable<StoredSection | undefined>;
  /** The note's sections, in order. */
  sectionsOf(note: NoteId): Awaitable<StoredSection[]>;
  /** Index-wide counts; equal to a fresh `MemoryKeywordIndex`'s for the same sections. */
  statistics(): Awaitable<IndexStatistics>;
}

// ---------------------------------------------------------------------------
// Meta and the aggregate

/** A small string key-value store. */
export interface MetaStore {
  get(key: string): Awaitable<string | undefined>;
  set(key: string, value: string): Awaitable<void>;
  delete(key: string): Awaitable<void>;
}

export interface StoresOptions {
  /** Analyzer for a new or reset term index. Default `keyword.DEFAULT_ANALYZER_OPTIONS`. */
  readonly analyzer?: Partial<AnalyzerOptions>;
  /** The clock, in Unix seconds, for future-entry checks. Default: the system clock. */
  readonly now?: () => number;
}

/** Every store of one brain. */
export interface Stores {
  /** Original data. */
  readonly events: EventLog;
  /** Original data: the local names-revision history. Survives `resetIndex`. */
  readonly names: NameStore;
  /** Durable meta, kept beside the event log (survives `resetIndex`). */
  readonly meta: MetaStore;
  /** Derived data. */
  readonly scores: ScoreStore;
  readonly notes: NoteStore;
  readonly terms: TermIndex;
  /** Derived meta, deleted by `resetIndex`. */
  readonly indexMeta: MetaStore;
  /**
   * Runs `fn` so that its writes to the derived stores (notes, links, terms,
   * scores, index meta) commit together, or not at all if it throws. Writes to
   * `events`, `names` and `meta` are not covered. Use it around an index
   * pass: it is also much faster than one transaction per write. Calls may
   * nest (the inner one joins the outer). Don't run other writes concurrently
   * on the same stores while it is pending.
   */
  indexTransaction<T>(fn: () => Awaitable<T>): Promise<T>;
  /**
   * Deletes all derived data (notes, links, sections, postings, scores,
   * fold cursor, index meta) and keeps the event log, change records, the
   * names-revision history and meta. The term index then uses
   * `options.analyzer` (default: the analyzer the stores were opened with).
   */
  resetIndex(options?: { readonly analyzer?: Partial<AnalyzerOptions> }): Awaitable<void>;
  close(): Awaitable<void>;
}

// ---------------------------------------------------------------------------
// Errors

/** `applyFold` was given a batch computed from a stale cursor. Re-read and retry. */
export class FoldConflictError extends Error {
  override name = 'FoldConflictError';
  readonly expected: number;
  readonly actual: number;
  constructor(expected: number, actual: number) {
    super(`fold cursor is ${actual}, but the batch was computed from ${expected}`);
    this.expected = expected;
    this.actual = actual;
  }
}

/** `NameStore.advance` was computed from a stale head. Re-read and retry. */
export class NamesConflictError extends Error {
  override name = 'NamesConflictError';
  readonly expected: number;
  readonly actual: number;
  constructor(expected: number, actual: number) {
    super(`names head is ${actual}, but the update was computed from ${expected}`);
    this.expected = expected;
    this.actual = actual;
  }
}

/** Scores were folded with other half-lives; they must be rebuilt from the log. */
export class HalfLifeMismatchError extends Error {
  override name = 'HalfLifeMismatchError';
  readonly stored: HalfLives;
  readonly requested: HalfLives;
  constructor(stored: HalfLives, requested: HalfLives) {
    super(
      `scores were folded with half-lives ${JSON.stringify(stored)}, not ${JSON.stringify(requested)}; rebuild them from the event log`,
    );
    this.stored = stored;
    this.requested = requested;
  }
}

/** Scores were folded with another burst window; they must be rebuilt from the log. */
export class BurstWindowMismatchError extends Error {
  override name = 'BurstWindowMismatchError';
  readonly stored: number;
  readonly requested: number;
  constructor(stored: number, requested: number) {
    super(
      `scores were folded with burst window ${stored}, not ${requested}; rebuild them from the event log`,
    );
    this.stored = stored;
    this.requested = requested;
  }
}

/** A stored database needs a migration this version cannot do. Nothing was changed. */
export class MigrationRequiredError extends Error {
  override name = 'MigrationRequiredError';
}
