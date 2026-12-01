// The engine's request and result types, version 2 (permanent ids and names;
// PLAN.md section 4, "Identity"): the contract between the brain logic and its
// hosts (the CLI commands, the web app's worker, the server). Every argument
// and result is plain data that survives `JSON.stringify`/`JSON.parse`
// unchanged (no Map, no Date, no undefined that matters, no non-finite
// numbers), so it can cross a worker boundary or a network. Failures a caller
// must handle are results (`SaveResult` with status `'conflict'`); misuse
// throws an `EngineError` (see `toJSON`).
//
// Notes are objects with permanent ids; a path is a name. Methods take a
// `NoteRef` (an id or a path) and every view carries both. Hosts see and send
// **visible** text (links by name); the engine stores the **stored** form
// (links by id) and reads visible text back against the names revision it
// was rendered at (`asOf`). Content hashes are of the stored form, so a rename
// never makes a linking note look changed.

import type { IndexSummary } from '../indexing/pass.js';
import type { Snippet } from '../keyword/snippet.js';
import type { EventKind } from '../timescore/kinds.js';
import type { FolderRole, FolderRolesConfig } from '../markdown/roles.js';
import type { NameRecord } from '../names/records.js';
import type { ObjectKind } from '../names/ids.js';
import type { DecayedView } from '../ranking/decayed.js';
import type { RankComponents } from '../ranking/rank.js';
import type { RankMode } from '../ranking/params.js';
import type { BrainConfig } from '../storage/config.js';
import type { ConvertV1Report } from '../storage/convert-v1.js';
import type { RespellReport, WorkingScan } from '../storage/content.js';
import type {
  SyncChange,
  SyncEvent,
  SyncName,
  SyncNote,
  SyncRequest,
  SyncResponse,
} from '../sync/protocol.js';
import type {
  AppendResult,
  ChangeRecord,
  FolderId,
  HalfLives,
  LogKind,
  NameState,
  NoteId,
  NoteRole,
  ObjectId,
  RejectReason,
} from '../storage/types.js';

export type { IndexSummary } from '../indexing/pass.js';
export type { RankMode } from '../ranking/params.js';
export type {
  ChangeRecord,
  FolderId,
  NoteId,
  NoteRole,
  ObjectId,
  RejectReason,
} from '../storage/types.js';

/**
 * A note as a host names it: its id (`n_…`), or a brain-relative path ending
 * in `.md` (`memos/Idea.md`), resolved against the current names. A path
 * through a link (a second name) reaches the link's note. The two cannot be
 * confused: a path ends in `.md`, an id never does.
 */
export type NoteRef = string;

/**
 * An object as a host names it: an id (`n_…`, `f_…`, `l_…`), or a path: a
 * note or link as `a/Name.md`, a folder as `a/b`.
 */
export type ObjectRef = string;

/** A note's id with its current path, for display; `path` is null when the note is not placed (dangling or deleted). */
export interface NoteName {
  readonly id: NoteId;
  readonly path: string | null;
}

/**
 * `T` with every number widened to `number | null`: a non-finite number
 * (`-Infinity`, timescore's EMPTY log score: "no events") is sent as `null`.
 */
export type Finite<T> = T extends number
  ? number | null
  : T extends readonly (infer U)[]
    ? Finite<U>[]
    : T extends object
      ? { [K in keyof T]: Finite<T[K]> }
      : T;

// ---------------------------------------------------------------------------
// Errors

export type EngineErrorCode =
  /** Not a note id, and not a brain-relative markdown path (empty, absolute, climbs out, not `.md`). */
  | 'invalid-path'
  /** The path's role is `excluded`. Nothing about it is read, stored or logged. */
  | 'excluded'
  /** No such note or object, or the path has no role (roles are declared and none matches). */
  | 'not-found'
  /** The name is taken in that folder (compared case-insensitively and NFC-normalized). */
  | 'exists'
  /** A folder would move inside itself. */
  | 'cycle'
  /** A folder to delete still holds notes, folders or links. */
  | 'not-empty'
  /** The note is a `source`, which is immutable once it exists. */
  | 'source-immutable'
  /** The brain declares no `dated` pattern, so there is no diary. */
  | 'no-dated-pattern'
  /**
   * A working folder has a file no note names (or a note whose file is
   * missing) where the request needs a decision: `mv`, `rm` or `commit` says
   * which it was (PLAN.md section 4: renames are never inferred).
   */
  | 'unknown-file'
  /**
   * The note has a name here but its text is not on this device (`NoteAbsence`):
   * its name came through sync and its text did not (a note over 2 MB stays on
   * the device that has it; otherwise the text has not arrived yet). Reading it
   * says so; saving, restoring or deleting it is refused, since this device
   * never had the text it would replace.
   */
  | 'text-absent'
  /** Any other bad argument (a malformed date, an unknown mode, a bad export line). */
  | 'invalid-argument';

/** A request the engine refuses. Thrown; `toJSON()` gives `{ name, code, message, path }`. */
export class EngineError extends Error {
  override name = 'EngineError';
  readonly code: EngineErrorCode;
  /** The path (or id) concerned, when there is one. */
  readonly path: string | null;
  constructor(code: EngineErrorCode, message: string, path: string | null = null) {
    super(message);
    this.code = code;
    this.path = path;
  }
  toJSON(): { name: string; code: EngineErrorCode; message: string; path: string | null } {
    return { name: this.name, code: this.code, message: this.message, path: this.path };
  }
}

/** True for an `EngineError`, or its `toJSON()` form after crossing a boundary. */
export function isEngineError(value: unknown): value is { code: EngineErrorCode; message: string } {
  return (
    value instanceof EngineError ||
    (typeof value === 'object' &&
      value !== null &&
      (value as { name?: unknown }).name === 'EngineError' &&
      typeof (value as { code?: unknown }).code === 'string')
  );
}

// ---------------------------------------------------------------------------
// Index

export interface IndexOptions {
  /** Delete all derived data and rebuild it from the text, the names and the event log. */
  readonly rebuild?: boolean;
  /** Notes known to have changed; always re-read (see `indexing.IndexPassOptions`). */
  readonly ids?: readonly NoteId[];
  /** Objects whose names changed (a `move`): they and every note linking to them are reindexed. */
  readonly renamed?: readonly ObjectId[];
}

// ---------------------------------------------------------------------------
// Search and lists

export interface SearchOptions {
  /** Default `'hot'`. */
  readonly mode?: RankMode;
  /** At most this many results. Default 20. */
  readonly limit?: number;
  /**
   * Only notes whose date (`YYYY-MM-DD`, from the path) is on or after this
   * date. Giving `since` or `until` restricts the results to notes with a
   * date: dated entries and dated blog posts.
   */
  readonly since?: string;
  /** Only notes whose date is on or before this date (inclusive). */
  readonly until?: string;
}

export interface ListOptions {
  /** At most this many results. Default 20. */
  readonly limit?: number;
}

/** One ranked note or dangling target, ready to display and explain. */
export interface ResultView {
  /** The scored item: the note's id (a dangling target is a note too). */
  readonly item: NoteId;
  /** The note's current path, or null for a dangling target. */
  readonly path: string | null;
  readonly dangling: boolean;
  /**
   * The note's title; for a dangling target, its name in the name table (the
   * link text as first written, capitals kept).
   */
  readonly title: string;
  /** The note's role; null for a dangling target. */
  readonly role: NoteRole | null;
  /** A dated note's (or dated blog post's) date; otherwise null. */
  readonly date: string | null;
  /** For a blog post, whether its front matter says `published: true`; null otherwise. */
  readonly published: boolean | null;
  /** The best-matching section (search only), `<note id>#<index>`. */
  readonly sectionId: string | null;
  readonly heading: string | null;
  /** Search only. Of the visible text. */
  readonly snippet: Snippet | null;
  /** Higher ranks first. */
  readonly rankKey: number | null;
  /** Why it ranked here: relevance, log scores per half-life and kind, the signal. */
  readonly components: Finite<RankComponents>;
  /** The same activity as "score now" numbers (`ranking.decayed`), for display. */
  readonly now: Finite<DecayedView>;
}

export interface SearchResponse {
  readonly mode: RankMode;
  /** The query as given; null for an activation list. */
  readonly query: string | null;
  /** The time the "score now" view was computed for, Unix seconds. */
  readonly at: number;
  readonly results: ResultView[];
}

// ---------------------------------------------------------------------------
// Notes

export interface ReadNoteOptions {
  /** Log a `read` event (scored notes only: memos and blog posts). Default true. */
  readonly record?: boolean;
}

export interface SectionView {
  readonly index: number;
  /** Null for the preamble. */
  readonly heading: string | null;
  /** 1-based first and last lines. */
  readonly startLine: number;
  readonly endLine: number;
}

/** An outgoing link of a note, by id with its current name. */
export interface LinkView {
  readonly id: NoteId;
  /** The note's current path; null when it is not placed. */
  readonly path: string | null;
  /** The name a link to it renders as (its bare name, or its full path when shared; `names.linkSpelling`). */
  readonly name: string;
  /** True when the target is not placed: a dangling target or a deleted note. */
  readonly dangling: boolean;
}

export interface NoteView {
  readonly id: NoteId;
  /** The path it was read at: the note's own path, or the link's path when read through a link (second name). */
  readonly path: string;
  /** The note's own current path (differs from `path` when read through a link). */
  readonly notePath: string;
  /** The note's **visible** text, rendered at `namesRevision`. */
  readonly text: string;
  /** `storage.contentHash` of the **stored** form: pass it back as `baseHash` when saving. */
  readonly hash: string;
  /**
   * The names revision `text` was rendered at (the local revision on an
   * offline copy; the server's mutation number over the remote routes).
   * Pass it back as `asOf` when saving.
   */
  readonly namesRevision: number;
  /** Modification time, Unix seconds. */
  readonly mtime: number;
  readonly title: string;
  readonly role: NoteRole;
  readonly date: string | null;
  /**
   * For a blog post: true when its front matter says `published: true`
   * (`markdown.isPublished`), false for a draft. Null for every other role.
   */
  readonly published: boolean | null;
  readonly sections: SectionView[];
  /** Outgoing links, by id, sorted by path then id (dangling ones last). */
  readonly links: LinkView[];
  /** Notes linking here, sorted by path. */
  readonly backlinks: NoteName[];
  /** Other names of this note (links to it), by path. */
  readonly aliases: string[];
  /** True when this read was logged as a `read` event (scored notes only: memos and blog posts). */
  readonly recorded: boolean;
}

export interface SaveNoteOptions {
  /** The reason, for the change record. Its first word may be an op tag. */
  readonly message?: string | null;
  /**
   * The hash (of the stored form) the edit was made against (`NoteView.hash`).
   * If the stored note's hash differs, nothing is written and the result is a
   * conflict. `null` means "create only": a conflict if the note has text.
   * Omit to overwrite.
   */
  readonly baseHash?: string | null;
  /**
   * The names revision the text was rendered at (`NoteView.namesRevision`):
   * its links are read back against the names as they were then, so a link
   * typed before a rename still finds its note. Default: the current names.
   */
  readonly asOf?: number;
  /**
   * For a note named by id that has no folder (a deleted note, a dangling
   * target): the path to place it at, creating folders, keeping its id (a
   * restore of a deleted note). Ignored for a placed note.
   */
  readonly placeAt?: string;
}

export interface ChangeOptions {
  readonly message?: string | null;
}

export type SaveResult =
  | {
      readonly status: 'saved';
      readonly id: NoteId;
      readonly path: string;
      /** Hash of the stored form. */
      readonly hash: string;
      /** True when the note had no text before (a new note, or a dangling target given text). */
      readonly created: boolean;
      readonly mtime: number;
      /** The names revision after the save (a create, or new dangling targets, add name records). */
      readonly namesRevision: number;
      readonly change: ChangeRecord;
      readonly index: IndexSummary;
    }
  /** The stored form equals the stored text: nothing was written or recorded. */
  | {
      readonly status: 'unchanged';
      readonly id: NoteId;
      readonly path: string;
      readonly hash: string;
    }
  | {
      readonly status: 'conflict';
      /** Null for a create whose path names nothing yet. */
      readonly id: NoteId | null;
      readonly path: string;
      readonly baseHash: string | null;
      /** The stored version's hash; null when the note has no text. */
      readonly currentHash: string | null;
      /** The stored version as visible text, to merge against; null when the note has no text. */
      readonly currentText: string | null;
      /** The names revision `currentText` is rendered at. */
      readonly namesRevision: number;
    };

/** Moving or renaming a note, folder or link (`Engine.move`): name records only, no new version of any text. */
export interface MoveOptions extends ChangeOptions {
  /**
   * The names revision `from` and `to` were typed against (default: current).
   * Lets a host that showed the names at some revision move what it showed.
   */
  readonly asOf?: number;
}

export interface MoveResult {
  readonly status: 'moved';
  readonly id: ObjectId;
  readonly object: ObjectKind;
  /** Paths before and after (`a/Name.md` for a note or link, `a/b` for a folder). */
  readonly from: string;
  readonly to: string;
  /** The names revision after the move. */
  readonly namesRevision: number;
  /** Role patterns in the config rewritten because the folder they name moved; empty when none. */
  readonly rolePatterns: readonly { readonly from: string; readonly to: string }[];
  /** A change record listing the moved note (for a folder: every note inside it). */
  readonly change: ChangeRecord;
  /** The working folder's respell, on hosts that have one; null otherwise. */
  readonly respelled: RespellReport | null;
  readonly index: IndexSummary;
}

export interface DeleteResult {
  readonly status: 'deleted';
  readonly id: NoteId;
  readonly path: string;
  readonly change: ChangeRecord;
  readonly index: IndexSummary;
}

/** A folder (`Engine.folders`). Empty folders are kept but not shown, so hosts usually filter them. */
export interface FolderView {
  readonly id: FolderId;
  readonly path: string;
  /** Placed notes directly inside. */
  readonly notes: number;
  /** Placed folders directly inside. */
  readonly folders: number;
}

// ---------------------------------------------------------------------------
// The outline (`Engine.tree`; PLAN.md section 6, "Browse")

export interface TreeOptions {
  /** The folder to start from: an id (`f_…`) or a path (`memos/garden`). Default: the root. */
  readonly folder?: ObjectRef;
  /**
   * How many levels of entries to include below the start folder: 1 lists
   * only what is directly inside it, with its subfolders' counts but not
   * their entries (`entries: null`); 0 gives the start folder's counts
   * alone. Default: everything.
   */
  readonly depth?: number;
}

/** A folder in the outline. */
export interface TreeFolder {
  readonly kind: 'folder';
  readonly id: FolderId;
  /** Its name; `''` for the root. */
  readonly name: string;
  /** Its brain-relative path; `''` for the root. */
  readonly path: string;
  /** What the folder is for, from the role patterns (`markdown.createFolderRoleResolver`); null when no pattern names it. */
  readonly role: FolderRole | null;
  /** Notes directly inside (second names not counted). */
  readonly notes: number;
  /** Notes inside, at any depth. */
  readonly total: number;
  /** Folders directly inside. */
  readonly folders: number;
  /**
   * What is inside: folders first, then notes and second names, each group
   * ordered by the key that makes names unique in a folder (case-folded,
   * NFC-normalized, compared by UTF-16 code units). Null when the depth
   * limit stops above it.
   */
  readonly entries: TreeEntry[] | null;
}

/** A note in the outline. */
export interface TreeNote {
  readonly kind: 'note';
  readonly id: NoteId;
  /** Its file name, with `.md`. */
  readonly name: string;
  readonly path: string;
  /** Its role; null when no pattern gives it one (it is then not indexed). */
  readonly role: NoteRole | null;
  /** Its title (first heading, front matter or name); its name without `.md` when it is not indexed. */
  readonly title: string;
  /**
   * Present (true) when the note's text is not on this device: its name came
   * through sync and its text did not (`text-absent`). Absent otherwise.
   */
  readonly absent?: true;
}

/** A second name for a note (a link object; PLAN.md section 4, "Links"). */
export interface TreeLink {
  readonly kind: 'link';
  readonly id: ObjectId;
  /** Its file name, with `.md`. */
  readonly name: string;
  readonly path: string;
  /** The note it names. */
  readonly target: NoteId;
  /** That note's path; null when it is not placed. */
  readonly targetPath: string | null;
  /** True when the note is not placed: the link leads nowhere until retargeted or deleted. */
  readonly broken: boolean;
  /** The note's title; null when the link is broken or the note is not indexed. */
  readonly title: string | null;
  /** The note's role; null when broken or the note has none. */
  readonly role: NoteRole | null;
}

export type TreeEntry = TreeFolder | TreeNote | TreeLink;

/** `Engine.tree`: the outline from one folder down. */
export interface TreeView {
  /** The names revision the outline was read at (on the server, the mutation number). */
  readonly namesRevision: number;
  /** The start folder (the root unless `TreeOptions.folder`). */
  readonly root: TreeFolder;
}

// ---------------------------------------------------------------------------
// Guidance for agents (PLAN.md section 4; `Engine.guidance`, `Engine.createGuidance`)

/** One of the places guidance lives by default: `AGENTS.md`, `preferences/`, `skills/`. */
export interface GuidancePlace {
  /** `AGENTS.md`, `preferences` or `skills`. */
  readonly path: string;
  readonly object: 'note' | 'folder';
  /**
   * - `present`: there is a note (or a second name) or a folder there;
   * - `missing`: nothing is there, and `createGuidance` would make it;
   * - `blocked`: it cannot be guidance: the path is excluded, or a role that
   *   comes before `guide` (source, dated, blog) claims it.
   */
  readonly state: 'present' | 'missing' | 'blocked';
  /** The object's id when present. */
  readonly id: ObjectId | null;
  /** The role a note there has under the config now (for a folder, a note inside it); null for none. */
  readonly role: FolderRole | null;
}

export interface GuidanceStatus {
  /** The guide role's patterns in the config now. */
  readonly patterns: readonly string[];
  /** The default guide patterns (`markdown.DEFAULT_GUIDE_PATTERNS`) the config lacks, for places not blocked. */
  readonly missingPatterns: readonly string[];
  readonly places: readonly GuidancePlace[];
  /** True when nothing is missing: no pattern to add and no place to create. */
  readonly complete: boolean;
}

export interface GuidanceResult {
  /** The status after the call. */
  readonly status: GuidanceStatus;
  /** The guide patterns added to the config (it was re-indexed under them, logging nothing). */
  readonly addedPatterns: readonly string[];
  /**
   * The memo pattern added with them (`['**']`) when the config declared no
   * roles at all: declaring one would otherwise leave every other note with
   * no role. Null when none was added.
   */
  readonly addedMemoPattern: string | null;
  /** The places made, by path (`AGENTS.md`, `preferences`, `skills`). */
  readonly created: readonly string[];
  /** The change record for a new `AGENTS.md`; null when no note was made. */
  readonly change: ChangeRecord | null;
  readonly namesRevision: number;
}

/** `Engine.guide` options. */
export interface GuideOptions {
  /** Log a `read` event for the instructions note, as `readNote` does. Default true. */
  readonly record?: boolean;
}

/** The owner's standing instructions (`AGENTS.md` by default), as a reader sees them. */
export interface GuideInstructions {
  readonly id: NoteId;
  readonly path: string;
  readonly title: string;
  /** Its visible text (links by name); null when the text is not on this device (`absent`). */
  readonly text: string | null;
  /** True when its name came through sync and its text did not (`text-absent`). */
  readonly absent: boolean;
  /** The stored form's hash; null when absent. */
  readonly hash: string | null;
  /** True when a `read` event was logged for it. */
  readonly recorded: boolean;
}

/** A preference (or a skill's `SKILL.md`) in `Engine.guide`'s lists: never more of its text than one line. */
export interface GuideEntry {
  readonly id: NoteId;
  readonly path: string;
  /** Its title (front matter, first heading or file name), as the outline shows it. */
  readonly title: string;
  /**
   * One line, derived on read and never stored: its front matter's
   * `description` (or `summary`), else its first paragraph's first sentence,
   * cut to 200 characters on a word boundary (`markdown.noteDescription`).
   * Null when it has neither, or its text is not on this device.
   */
  readonly description: string | null;
  /** Present (true) when its text is not on this device (`text-absent`). */
  readonly absent?: true;
}

/** A skill: a folder in `skills/` with a `SKILL.md`, which is the entry. */
export interface GuideSkill extends GuideEntry {
  /** The skill's name: its folder's name. */
  readonly name: string;
  /** Its folder's path (`skills/release`). */
  readonly folder: string;
  /** Other markdown in the skill's folder (at any depth), by path. */
  readonly files: readonly string[];
}

/** `Engine.guide`: what an agent receives at the start of a session. */
export interface GuideView {
  /** The names revision it was read at (on the server, the mutation number). */
  readonly namesRevision: number;
  /**
   * The root note the guide role names (`AGENTS.md` when it is one, else the
   * first by name); null when there is none.
   */
  readonly instructions: GuideInstructions | null;
  /** Guide notes in `preferences/` (at any depth), in name order: folders' notes before subfolders'. */
  readonly preferences: readonly GuideEntry[];
  /** Skills in `skills/`, by folder name. */
  readonly skills: readonly GuideSkill[];
  /** Markdown in `skills/` that belongs to no skill (no `SKILL.md` in its folder), by path. */
  readonly looseSkillFiles: readonly string[];
  /** Which places and patterns exist (`Engine.guidance`), to tell missing from empty. */
  readonly status: GuidanceStatus;
}

// ---------------------------------------------------------------------------
// Links: a second name for a note (PLAN.md section 4, "Links")

/** A link object: its own id, folder and name, and a target note. */
export interface LinkObjectView {
  readonly id: ObjectId;
  /** The link's own path (`a/CLAUDE.md`). */
  readonly path: string;
  readonly target: NoteId;
  /** The target's current path; null when the target is not placed. */
  readonly targetPath: string | null;
  /** True when the target is not placed: the link resolves to nothing until retargeted or deleted. */
  readonly broken: boolean;
}

export interface LinkResult {
  readonly status: 'linked' | 'retargeted' | 'unlinked';
  readonly link: LinkObjectView;
  readonly namesRevision: number;
  readonly change: ChangeRecord;
}

// ---------------------------------------------------------------------------
// Names

/** A name entry as the engine reports it (`Engine.names`). */
export interface NameEntryView {
  /** The record id. */
  readonly id: string;
  readonly record: NameRecord;
  readonly time: number;
  readonly client: string;
  readonly state: NameState;
  /** The server's mutation number once accepted; null otherwise. */
  readonly mutation: number | null;
}

export interface NamesOptions {
  /**
   * Only entries accepted after this server mutation number, and no pending
   * ones (the remote CLI's `names?since=`). Omit for every entry in replay
   * order, pending included.
   */
  readonly sinceMutation?: number;
}

export interface NamesView {
  /** The current names revision (the local revision; on the server, the mutation number). */
  readonly revision: number;
  /** Name entries in replay order (accepted by mutation, then pending), excluded objects left out. */
  readonly entries: NameEntryView[];
}

// ---------------------------------------------------------------------------
// Commit, log, status

export interface CommitOptions {
  readonly message?: string | null;
  /**
   * Commit only uncommitted notes at or inside these brain-relative paths or
   * folders (`''` is the whole brain), as typed. An unknown file named here
   * is committed as a new note. Default: every uncommitted note.
   */
  readonly paths?: readonly string[];
}

export interface CommitResult {
  /** False when nothing (among `paths`) was uncommitted. */
  readonly committed: boolean;
  readonly change: ChangeRecord | null;
  /** Uncommitted notes left after this commit. */
  readonly remaining: NoteName[];
  /** Unknown files committed as new notes, with their new ids. */
  readonly created: NoteName[];
  /**
   * Files a working folder holds over notes whose text is not on this device
   * (`NoteAbsence.file`): never committed, since this device never had the
   * text they would replace. A commit that names only such files is refused
   * (`text-absent`).
   */
  readonly refused: NoteName[];
  /** The index pass the commit ran first. */
  readonly index: IndexSummary;
}

/** A change record with its notes' current paths, for display. */
export interface ChangeView extends ChangeRecord {
  /** `notes` in the same order, with their current paths (null when not placed). */
  readonly paths: readonly (string | null)[];
}

export interface LogOptions {
  /** Only changes that touched this note (an id or its current path). */
  readonly note?: NoteRef;
  /** Only changes with this op tag. */
  readonly op?: string;
  /** Only changes at or after this Unix time. */
  readonly since?: number;
  /** Only changes before this Unix time (half-open). */
  readonly until?: number;
  /** At most this many records. */
  readonly limit?: number;
  /** Include changes that touch only `dated` files. Default false. */
  readonly all?: boolean;
  /**
   * Only changes whose message matches these words: every word (stemmed like
   * search, with core's tokenizer) must occur in the message, and a quoted
   * phrase must occur as written. Newest first, like every log. Blank: no
   * filter. Change messages are searched here, never mixed into note search.
   */
  readonly query?: string;
}

export interface EngineStatus {
  readonly clientId: string;
  readonly notes: { readonly total: number } & Readonly<Record<NoteRole, number>>;
  readonly sections: number;
  /** Distinct dangling link targets. */
  readonly dangling: number;
  /**
   * Every log entry by kind, name records included (`EventLog.countByKind`).
   * Replicas that hold the same activity can still differ in `name` (a
   * server's merges, a client's pending or rejected entries): to ask "is
   * there any activity", or to compare replicas, read `activity`.
   */
  readonly events: Readonly<Record<LogKind, number>>;
  /** Activity events only (reads, edits, mentions), by kind: what scores are folded from. */
  readonly activity: Readonly<Record<EventKind, number>> & { readonly total: number };
  /** Change records. */
  readonly changes: number;
  /** Notes changed since the last change record, sorted by path. */
  readonly uncommitted: NoteName[];
  /**
   * A working folder's unknown files and missing notes (both empty for other
   * hosts). A note whose text never reached this device is not missing: it
   * is in `absent`.
   */
  readonly unknown: readonly string[];
  readonly missing: WorkingScan['missing'];
  /** Notes placed here whose text is not on this device (`NoteAbsence`), sorted by path. */
  readonly absent: readonly NoteAbsence[];
  readonly names: {
    /** The current names revision. */
    readonly revision: number;
    /** A working folder's recorded revision; null for other hosts. */
    readonly working: number | null;
    /** Name entries not yet accepted by a server. */
    readonly pending: number;
    /** Name entries in the log, whatever their state (`events.name`). */
    readonly records: number;
  };
  readonly fold: { readonly cursor: number; readonly lastSeq: number };
  /** When the brain was first indexed, Unix seconds; null if never. */
  readonly firstIndexedAt: number | null;
  readonly config: {
    readonly weights: BrainConfig['weights'];
    readonly alpha: number;
    readonly halfLives: HalfLives;
    /** The burst rule's window in seconds (`BrainConfig.burstWindow`). */
    readonly burstWindow: number;
    readonly roles: FolderRolesConfig;
    readonly analyzer: BrainConfig['analyzer'];
    readonly changeOps: readonly string[];
  };
}

/**
 * A note that has a name on this device but whose text is not here: its name
 * came through sync and its text did not. Either it is over 2 MB
 * (`sync.SYNC_LIMITS.maxNoteBytes`), which does not sync and stays on the
 * device that has it, or its text has not arrived yet (a sync that stopped
 * part way). Never shown as empty; never saved over here.
 */
export interface NoteAbsence {
  readonly id: NoteId;
  readonly path: string;
  /**
   * True when a working folder has a file at its path that is not taken as
   * the note's text (this device never had the text it would replace). The
   * file is left as it is; when the note's text arrives, the file is kept as
   * a conflict copy beside it.
   */
  readonly file: boolean;
}

/** A note too large to sync (over `sync.SYNC_LIMITS.maxNoteBytes`): it stays on this device only. */
export interface TooLargeNote {
  readonly id: NoteId;
  /** Its stored form's size in bytes (UTF-8). */
  readonly bytes: number;
}

export interface NoteTitle {
  readonly id: NoteId;
  readonly path: string;
  readonly title: string;
  readonly role: NoteRole;
  /** A dated note's (or dated blog post's) date; otherwise null. */
  readonly date: string | null;
  /** For a blog post, whether it is published (`NoteView.published`); null otherwise. */
  readonly published: boolean | null;
}

/** A dangling target (`Engine.danglingLinks`): a note with no folder that notes link to. */
export interface DanglingView {
  readonly id: NoteId;
  /** Its name: the link text as first written (capitals kept), and what a note created from it is called. */
  readonly name: string;
  /** How many notes link to it. */
  readonly count: number;
}

export interface DiaryPath {
  /** Brain-relative path of the day's dated entry. */
  readonly path: string;
  /** `YYYY-MM-DD`. */
  readonly date: string;
  /** The entry's note id, or null when it does not exist yet. */
  readonly id: NoteId | null;
}

export interface DiaryEntry extends DiaryPath {
  readonly id: NoteId;
  /** True when this call created the file (with a `# <date>` heading). */
  readonly created: boolean;
}

// ---------------------------------------------------------------------------
// Export and import (PLAN.md section 4, "Export format")

/** The format `exportLog` writes: the first line of every version 2 export. */
export const EXPORT_FORMAT_VERSION = 2;

/**
 * One line of `events.jsonl`, version 2. The first line is the `format`
 * header. Then, in order: name entries in replay order, then events and
 * change records in time order. A version 1 export has no header, `log`
 * lines keyed by path and `rename` kinds; `importLog` converts it
 * (`storage.convertV1`).
 */
export type ExportRecord =
  | {
      readonly type: 'format';
      readonly version: typeof EXPORT_FORMAT_VERSION;
      /**
       * The names revision the export's note files were rendered at: with the
       * `name` lines, a reader can read the files back to stored form.
       */
      readonly namesRevision: number;
    }
  | {
      readonly type: 'name';
      readonly id: string;
      readonly record: NameRecord;
      readonly time: number;
      readonly client: string;
      /** The server's mutation number when accepted; null when pending. Rejected entries are not exported. */
      readonly mutation: number | null;
    }
  | {
      readonly type: 'log';
      readonly id: string;
      readonly kind: Exclude<LogKind, 'name'>;
      readonly item: NoteId;
      readonly time: number;
      readonly client: string;
    }
  | {
      readonly type: 'change';
      readonly id: string;
      readonly time: number;
      readonly client: string;
      readonly message: string | null;
      readonly op: string | null;
      readonly notes: readonly NoteId[];
      readonly conflictOf: NoteId | null;
    };

export interface ImportResult {
  /** Events. */
  readonly log: AppendResult;
  readonly names: AppendResult;
  readonly changes: AppendResult;
  /** What folding into scores did afterwards. */
  readonly folded: { readonly events: number };
  /** Set when the input was a version 1 export and was converted first. */
  readonly converted: ConvertV1Report | null;
}

// ---------------------------------------------------------------------------
// Sync (PLAN.md section 7, "Sync protocol, version 2")

/**
 * Changes that arrived from elsewhere, to store as they are: name entries
 * (accepted, with mutation numbers), note texts by id in stored form
 * (written or deleted without any base check), events and change records.
 * Nothing is logged for them (PLAN.md section 4, "What does not count").
 * Names are applied before notes.
 */
export interface RemoteApplyInput {
  readonly names?: readonly SyncName[];
  readonly notes?: readonly SyncNote[];
  readonly events?: readonly SyncEvent[];
  readonly changes?: readonly SyncChange[];
}

export interface RemoteApplyResult {
  /** Notes written and removed, in the order applied. */
  readonly written: NoteId[];
  readonly removed: NoteId[];
  /** Name entries appended (or settling this copy's pending ones). */
  readonly names: AppendResult & { readonly settled: number };
  /** The names revision afterwards. */
  readonly namesRevision: number;
  /** Notes, names and events left out because they are excluded here or have no role. */
  readonly skipped: number;
  readonly events: AppendResult;
  readonly changes: AppendResult;
  /** The working folder's respell after the names changed, on hosts that have one; null otherwise. */
  readonly respelled: RespellReport | null;
  /** The index pass over the written notes and every note whose rendering changed (it logged nothing). */
  readonly index: IndexSummary;
}

/** `Engine.syncStatus()`: where this copy stands with its server. */
export interface SyncStatus {
  /** The copy's base: the last server mutation number applied; 0 before the first sync. */
  readonly since: number;
  readonly pushedEventSeq: number;
  readonly pushedChangeSeq: number;
  /** Notes whose server version is known (they have a base hash). */
  readonly synced: number;
  /** When a sync last completed, Unix seconds; null if never. */
  readonly lastSyncAt: number | null;
  /**
   * What the next sync would push: name entries still pending, notes whose
   * text changed since their base (not those too large to sync), events and
   * change records.
   */
  readonly pending: {
    readonly names: number;
    readonly notes: number;
    readonly events: number;
    readonly changes: number;
  };
  /**
   * Notes whose text is too large to sync, with their paths: they stay on
   * this device only (their names still sync), sorted by path.
   */
  readonly tooLarge: readonly (TooLargeNote & { readonly path: string })[];
}

export interface PrepareSyncOptions {
  /** At most this many ops. Default 500. */
  readonly maxOps?: number;
  /** At most about this many bytes of note text (one write is always taken). Default 8 MiB. */
  readonly maxEditBytes?: number;
  /** At most this many events. Default 5000. */
  readonly maxEvents?: number;
  /** At most this many change records. Default 1000. */
  readonly maxChanges?: number;
}

/** `Engine.prepareSync()`: the request to send, plus what `applySync` needs to finish it. */
export interface PreparedSync {
  readonly request: SyncRequest;
  /** The local seq of the last event and change record in the request (or the previous cursor). */
  readonly cursor: { readonly eventSeq: number; readonly changeSeq: number };
  /** For each op's `seq`: what it was (a name entry's record id, or a note's write or delete). */
  readonly ops: readonly (
    | { readonly seq: number; readonly op: 'name'; readonly entry: string }
    | { readonly seq: number; readonly op: 'write' | 'delete'; readonly id: NoteId }
  )[];
  /** True when there was more to push than fits in one request. */
  readonly more: boolean;
  /** Notes too large to sync (over `sync.SYNC_LIMITS.maxNoteBytes`); they stay local. */
  readonly tooLarge: TooLargeNote[];
}

export interface SyncConflict {
  /** The note or object concerned, and its path now. */
  readonly id: ObjectId;
  readonly path: string | null;
  /** `conflict`: a stale write or delete; `rejected`: see `reason`. */
  readonly status: 'conflict' | 'rejected';
  /** For `rejected`: why. A newer server may send a reason this copy does not know. */
  readonly reason: RejectReason | string | null;
  /** For a conflict: the new note that keeps this copy's version, and its path; null when nothing was kept (a delete). */
  readonly conflictId: NoteId | null;
  readonly conflictPath: string | null;
}

/** `Engine.applySync()`: what one round did. */
export interface SyncOutcome {
  /** The server mutation number this copy is now at (the next `since`). */
  readonly mutation: number;
  /** True when another round is needed: the server has more, or there is more to push. */
  readonly more: boolean;
  readonly pushed: {
    readonly ops: number;
    readonly applied: number;
    readonly duplicates: number;
    readonly events: number;
    readonly changes: number;
  };
  /** Ops the server did not apply; tell the person. Nothing was lost. */
  readonly conflicts: SyncConflict[];
  /** What this copy took from the server: never its own changes echoed back. */
  readonly received: {
    /** Name entries from elsewhere, newly stored (this copy's own, settled, are not counted). */
    readonly names: number;
    /** Notes written or removed here from the server's versions (not this copy's own writes coming back). */
    readonly notes: number;
    readonly events: number;
    readonly changes: number;
  };
  /** True when the server's names reordered this copy's pending ones (a new names revision, a respell). */
  readonly renamed: boolean;
  /**
   * Notes the server sent that were not applied because this copy changed
   * them since the last sync. The next round pushes this copy's version,
   * which then conflicts and is kept beside the server's.
   */
  readonly waiting: NoteId[];
  /** Notes and entries from the server left out (excluded or no role here). */
  readonly skipped: number;
}

// ---------------------------------------------------------------------------
// The engine

/**
 * One brain's logic, over its stores and text. Every method is async and its
 * arguments and results are plain, JSON-safe data. Calls are serialized: a
 * call starts after the previous one finished, so a host may fire several
 * at once.
 */
export interface Engine {
  /** The config the engine was created with (or as a move last rewrote its role patterns). */
  readonly config: BrainConfig;
  /** Runs an index pass (and the fold); returns its summary. */
  index(options?: IndexOptions): Promise<IndexSummary>;
  /** Keyword search over every indexed role. An empty query is `list(mode)`. Logs nothing. */
  search(query: string, options?: SearchOptions): Promise<SearchResponse>;
  /** The activation list for `mode` (default `'hot'`): scored notes (memos, blog posts) and dangling targets. Logs nothing. */
  list(mode?: RankMode, options?: ListOptions): Promise<SearchResponse>;
  /**
   * A note with its visible text, sections, links and backlinks; logs a
   * `read` for a memo or blog post unless `record: false`.
   */
  readNote(note: NoteRef, options?: ReadNoteOptions): Promise<NoteView>;
  /**
   * Saves visible text: reads it back against the names as of `asOf`
   * (creating dangling targets for links that match nothing), checks the
   * base hash, writes the stored form, indexes it, and records a change. A
   * path that names nothing creates the note (with its folders), taking the
   * id of a dangling target of that name if there is one.
   */
  saveNote(note: NoteRef, text: string, options?: SaveNoteOptions): Promise<SaveResult>;
  /**
   * Saves a note's stored form as it is, with no reading back (restoring a
   * past version, applying an import). Base-checked like `saveNote`.
   */
  saveStored(id: NoteId, stored: string, options?: SaveNoteOptions): Promise<SaveResult>;
  /**
   * Renames or moves a note, folder or link to `to` (a path: `a/Name.md`, or
   * `a/b` for a folder), creating missing folders. Writes name records only;
   * rewrites role patterns that name a moved folder; respells the working
   * folder on hosts that have one.
   */
  move(from: ObjectRef, to: string, options?: MoveOptions): Promise<MoveResult>;
  /** Deletes a note's text and unplaces it; its id is kept (links to it now dangle). */
  deleteNote(note: NoteRef, options?: ChangeOptions): Promise<DeleteResult>;
  /** Deletes an empty folder (`not-empty` otherwise). */
  deleteFolder(
    folder: ObjectRef,
    options?: ChangeOptions,
  ): Promise<{ readonly id: FolderId; readonly path: string }>;
  /**
   * Makes one empty folder named `name` inside `parent` (a folder's id or
   * path; '' for the top level). The name must be a slug (`names.isSlug`):
   * `invalid-path` otherwise. `exists` when the name is taken in that
   * folder, `not-found` when the parent does not exist, `excluded` when it
   * is excluded. Writes one name record; no note changes, so no change
   * record is made.
   */
  createFolder(
    parent: ObjectRef,
    name: string,
    options?: ChangeOptions,
  ): Promise<{
    readonly id: FolderId;
    readonly path: string;
    readonly namesRevision: number;
  }>;
  /** Every placed folder, sorted by path. */
  folders(): Promise<FolderView[]>;
  /**
   * The second brain as an outline (`TreeView`): folders with their roles and
   * counts, the notes in them, and second names marked as such. Excluded
   * folders, notes and links into them never appear and are not counted.
   * Empty folders are included (a host may hide them). Logs nothing.
   */
  tree(options?: TreeOptions): Promise<TreeView>;

  /**
   * Which guidance places (`AGENTS.md`, `preferences/`, `skills/`) and
   * guide patterns this second brain lacks. Changes nothing; an existing
   * second brain is never given them unasked.
   */
  guidance(): Promise<GuidanceStatus>;
  /**
   * Adds what `guidance()` reports missing: the guide patterns (re-indexing
   * under the new roles without logging, as any config change), the folders
   * `preferences/` and `skills/`, and an `AGENTS.md` with a short starter
   * text (one change record, with `message`). Blocked places are left alone.
   */
  createGuidance(options?: ChangeOptions): Promise<GuidanceResult>;
  /**
   * What an agent reads at the start of a session (`somememos guide`): the
   * instructions note's text, and the preferences and skills, each with one
   * line. Reading the instructions logs one `read` event for that note, as
   * `readNote` does (unless `record` is false); the lists log nothing.
   * Excluded notes never appear.
   */
  guide(options?: GuideOptions): Promise<GuideView>;

  /** Gives `note` another name: a link at `path` (`a/CLAUDE.md`). */
  createLink(note: NoteRef, path: string, options?: ChangeOptions): Promise<LinkResult>;
  /** Points the link at another note. */
  retargetLink(link: ObjectRef, note: NoteRef, options?: ChangeOptions): Promise<LinkResult>;
  /** Deletes the link; its note is untouched. */
  deleteLink(link: ObjectRef, options?: ChangeOptions): Promise<LinkResult>;
  /** Every link object, sorted by path. */
  links(): Promise<LinkObjectView[]>;
  /** Links whose target is not placed, sorted by path. */
  brokenLinks(): Promise<LinkObjectView[]>;

  /** Name entries and the current names revision (`NamesOptions`). */
  names(options?: NamesOptions): Promise<NamesView>;
  /** Renders stored text at a names revision (default: current); for history and restore. */
  render(stored: string, options?: { readonly asOf?: number }): Promise<string>;

  /** The local-mode commit: an index pass, then one change record for the uncommitted notes. */
  commit(options?: CommitOptions): Promise<CommitResult>;
  /** Change records, newest first, with their notes' current paths; `query` searches their messages. */
  log(options?: LogOptions): Promise<ChangeView[]>;
  status(): Promise<EngineStatus>;
  /** Every indexed note's id, path, title and role, sorted by path (for link autocomplete). */
  noteTitles(): Promise<NoteTitle[]>;
  /** Dangling targets, most linked first. */
  danglingLinks(): Promise<DanglingView[]>;
  /** The dated entry's path for `date` (default: today, in the host's local time zone). */
  diaryPath(date?: string): Promise<DiaryPath>;
  /**
   * `diaryPath`, creating the note (and indexing it) if it does not exist.
   * The generated note holds only its heading and is not the person's edit,
   * so it is not uncommitted (no reminder names it) until they write in it.
   * `uncommitted: true` marks it uncommitted at once, for a host that
   * records every file it writes (the server, whose git history and change
   * log must agree).
   */
  ensureDiary(date?: string, options?: { readonly uncommitted?: boolean }): Promise<DiaryEntry>;
  /** The export, version 2: the `format` line, name entries, then events and change records in time order, as JSON lines. */
  exportLog(): Promise<string>;
  /**
   * Appends exported records (JSON lines, or parsed), skipping ids already
   * stored, then folds. A version 1 export (no `format` line) is converted
   * first (`storage.convertV1`, against the brain's current paths).
   */
  importLog(entries: string | readonly ExportRecord[]): Promise<ImportResult>;

  // --- Sync. An offline copy calls `prepareSync`, sends `request` to the
  // server, and passes the response to `applySync`, repeating while the
  // outcome says `more` (`runSync` does the loop). The server calls
  // `applyRemote` to store what it accepted.

  /**
   * Stores changes that arrived from elsewhere without logging events:
   * appends name entries (settling this copy's pending ones the server
   * accepted), refreshes the names (a new revision, and a respell of a
   * working folder), writes and deletes note texts by id, re-indexes the
   * written notes and every note whose rendering changed, appends events and
   * change records (ids already stored are skipped), and folds. Local changes
   * not yet indexed are indexed (and logged) first, so they are never taken
   * for remote ones. Does not change the sync state.
   */
  applyRemote(input: RemoteApplyInput): Promise<RemoteApplyResult>;
  /** Where this copy stands with its server, and what is waiting to be pushed. */
  syncStatus(): Promise<SyncStatus>;
  /**
   * Indexes local changes, then builds the next sync request: `delete` ops
   * for notes whose text is gone (first, so that a stale delete makes the
   * server reject the note's delete name record after it), then pending
   * name entries as `name` ops in local order, then `write` ops for notes
   * whose stored hash differs from their base; then events and change
   * records after the pushed cursors. Changes nothing.
   */
  prepareSync(options?: PrepareSyncOptions): Promise<PreparedSync>;
  /**
   * Applies the server's response to a prepared request: settles the name
   * entries (accepted with their mutation numbers, rejected with their
   * reasons; a rejected one takes the server's name), keeps a conflicting
   * write as a conflict copy (a new note beside the original, whose change
   * record has `conflictOf`), applies the response's names, then its notes
   * unless this copy changed them since the last sync, appends events and
   * change records, folds, and advances the sync state.
   */
  applySync(prepared: PreparedSync, response: SyncResponse): Promise<SyncOutcome>;
  /** Forgets the sync state: the next sync starts from `since: 0` and pushes every note. */
  resetSync(): Promise<void>;
  /**
   * The note each of these conflict copies belongs to (copy → original), as
   * recorded in the change record that kept it (`ChangeRecord.conflictOf`).
   * Ids with no record are left out.
   */
  conflictOriginals(ids: readonly NoteId[]): Promise<Record<NoteId, NoteId>>;
}
