// The engine's working state for one brain: its stores, where its text lives,
// its config, and the effective name table, with the operations the engine
// methods and sync share (PLAN.md section 4, "Identity"). Internal to the
// engine. Isomorphic.

import { ExcludedLinks, keepExcludedTargets } from '../indexing/links.js';
import { runIndexPass, type IndexSummary } from '../indexing/pass.js';
import { readFingerprints, readUncommitted, writeUncommitted } from '../indexing/state.js';
import * as markdown from '../markdown/index.js';
import { normalizeDanglingKey } from '../markdown/resolve.js';
import { idGenerator, type IdGenerator } from '../names/ids.js';
import { createNoteRecord, type NameRecord } from '../names/records.js';
import {
  NameTable,
  affectedNotes,
  ensureFolders,
  type NameRejection,
  type NameView,
} from '../names/table.js';
import { readBack, resolveTarget, type ReadBackOptions } from '../names/text.js';
import { parseBrainConfig, serializeBrainConfig, type BrainConfig } from '../storage/config.js';
import {
  contentFingerprint,
  contentHash,
  type NoteTextStore,
  type RespellReport,
  type TextEntry,
  type WorkingFolder,
} from '../storage/content.js';
import { NamesReplay, namesAt } from '../storage/names.js';
import type {
  Awaitable,
  ChangeInput,
  ChangeRecord,
  NameInput,
  NoteId,
  NoteRole,
  Stores,
} from '../storage/types.js';
import { changeOp, newId, normalizeChangeNotes, unixNow } from '../storage/validate.js';
import { isWorkingFolder } from '../storage/working.js';
import { SYNC_LIMITS } from '../sync/protocol.js';
import { EngineError, type IndexOptions } from './types.js';

export interface EngineOptions {
  readonly stores: Stores;
  /**
   * Where the notes' text lives: a `storage.NoteTextStore` holding the stored
   * form by note id (the web app's database, the server's repository,
   * `storage.createMemoryTextStore`), or a `storage.WorkingFolder` of visible
   * files at one names revision (the CLI's local mode and clones,
   * `storage.createWorkingFolder`). The engine tells them apart with
   * `storage.isWorkingFolder`.
   */
  readonly text: NoteTextStore | WorkingFolder;
  readonly config: BrainConfig;
  /** The clock, whole Unix seconds. Default: the system clock. Use the stores' clock. */
  readonly now?: () => number;
  /** Makes the ids of new notes, folders and links. Default: Web Crypto (`names.idGenerator()`). */
  readonly newId?: IdGenerator;
  /**
   * Called when a folder move rewrote role patterns in the config (PLAN.md
   * section 4), with the new config, so the host can store it. The engine
   * uses the new config from then on (`Engine.config`).
   */
  readonly onConfigChange?: (config: BrainConfig) => Awaitable<void>;
  /**
   * The largest note, in bytes of its stored form, this copy sends through
   * sync. Default and maximum `sync.SYNC_LIMITS.maxNoteBytes`; a lower value
   * lets tests make notes too large to sync without writing megabytes.
   */
  readonly maxSyncNoteBytes?: number;
}

/** Durable meta: the config the index was last built for (`serializeBrainConfig`). Also in ./reconfigure.ts. */
export const META_APPLIED_CONFIG = 'config.applied';

/**
 * Durable meta, working folders only: the notes placed here whose text this
 * copy never had (`NoteAbsence`), as a JSON array of ids, as last found. A
 * file that later appears at one of their paths is not taken as the note's
 * text: the working folder is seen through a mask that hides it
 * (`BrainContext.working`), until the note's text arrives through sync.
 */
export const META_ABSENT = 'text.absent';

/** The names as the engine sees them now. */
export interface Names {
  /** The effective table, at its head. */
  readonly table: NameTable;
  /** The head revision. */
  readonly head: number;
}

/** What the working-folder step before a pass found and did. */
export interface WorkingStep {
  /** Unknown files, not adopted, excluded ones left out. */
  readonly unknown: string[];
  /** Missing notes, excluded ones left out. */
  readonly missing: { id: NoteId; path: string }[];
  /** Unknown files adopted as new notes. */
  readonly adopted: { id: NoteId; path: string }[];
}

/** An EngineError for a name record the table refused. */
export function nameError(rejection: NameRejection, path: string | null): EngineError {
  switch (rejection.reason) {
    case 'name-taken':
      return new EngineError('exists', 'that name is taken in that folder', path);
    case 'cycle':
      return new EngineError('cycle', 'a folder cannot move inside itself', path);
    case 'folder-not-empty':
      return new EngineError('not-empty', 'the folder is not empty', path);
    case 'invalid-name':
      return new EngineError('invalid-path', `not an allowed name (${rejection.problem})`, path);
    case 'missing-parent':
    case 'unknown-id':
      return new EngineError('not-found', 'no such note or folder', path);
    default:
      return new EngineError(
        'invalid-argument',
        `the name change was refused (${rejection.reason})`,
        path,
      );
  }
}

/** The brain the engine works on (see the top of this file). */
export class BrainContext {
  readonly stores: Stores;
  /** Where the text lives; for a working folder, the masked view (`working`). */
  readonly text: NoteTextStore;
  /**
   * The working folder as the engine sees it: files at the paths of notes
   * whose text this copy never had (`META_ABSENT`) are hidden, so they are
   * never indexed, committed or sent as that note's text. Null for other hosts.
   */
  readonly working: WorkingFolder | null;
  /** The working folder itself, unmasked (to read a file the mask hides). */
  readonly rawWorking: WorkingFolder | null;
  readonly now: () => number;
  readonly newId: IdGenerator;
  readonly onConfigChange: ((config: BrainConfig) => Awaitable<void>) | undefined;
  /** `EngineOptions.maxSyncNoteBytes`, capped at the protocol's limit. */
  readonly maxSyncNoteBytes: number;
  config: BrainConfig;
  classifier: markdown.RoleClassifier;
  /** The working folder's last respell (`syncWorking`), for results that report it. */
  lastRespell: RespellReport | null = null;

  /** The effective names, kept in step with the log by applying only what is new. */
  readonly #replay = new NamesReplay();
  #names: Names | null = null;
  /** Excluded paths a working folder holds (no ids): links to them are kept as typed. */
  #excludedFiles: string[] = [];
  #excludedLinks = new WeakMap<NameView, ExcludedLinks>();
  /** The excluded links of the newest view asked for, updated record by record as the names move on. */
  #excludedHead: {
    lineage: object;
    revision: number;
    files: readonly string[];
    /** Excluded placed notes, by id, at their path. */
    paths: Map<NoteId, string>;
    links: ExcludedLinks;
  } | null = null;

  constructor(options: EngineOptions) {
    this.stores = options.stores;
    this.rawWorking = isWorkingFolder(options.text) ? options.text : null;
    this.working = this.rawWorking ? this.#masked(this.rawWorking) : null;
    this.text = this.working ?? options.text;
    this.now = options.now ?? unixNow;
    this.newId = options.newId ?? idGenerator();
    this.onConfigChange = options.onConfigChange;
    const limit = options.maxSyncNoteBytes;
    this.maxSyncNoteBytes =
      limit !== undefined && Number.isSafeInteger(limit) && limit > 0
        ? Math.min(limit, SYNC_LIMITS.maxNoteBytes)
        : SYNC_LIMITS.maxNoteBytes;
    this.config = options.config;
    this.classifier = markdown.createRoleClassifier(options.config.roles);
  }

  // --- Notes whose text is not on this device (`NoteAbsence`)

  #absentIds: Set<NoteId> | null = null;

  /** The working folder's recorded absent notes (`META_ABSENT`). */
  async absentRecorded(): Promise<ReadonlySet<NoteId>> {
    if (this.#absentIds) return this.#absentIds;
    const out = new Set<NoteId>();
    try {
      const value = JSON.parse((await this.stores.meta.get(META_ABSENT)) ?? '[]') as unknown;
      if (Array.isArray(value)) for (const id of value) if (typeof id === 'string') out.add(id);
    } catch {
      // A damaged record is found again by the next pass.
    }
    this.#absentIds = out;
    return out;
  }

  async #recordAbsent(ids: ReadonlySet<NoteId>): Promise<void> {
    const before = await this.absentRecorded();
    if (before.size === ids.size && [...ids].every((id) => before.has(id))) return;
    this.#absentIds = new Set(ids);
    if (ids.size === 0) await this.stores.meta.delete(META_ABSENT);
    else await this.stores.meta.set(META_ABSENT, JSON.stringify([...ids].sort()));
  }

  /** The note's text arrived (sync wrote it): it is no longer absent. */
  async #arrived(id: NoteId): Promise<void> {
    const recorded = await this.absentRecorded();
    if (!recorded.has(id)) return;
    const next = new Set(recorded);
    next.delete(id);
    await this.#recordAbsent(next);
  }

  /** The working folder seen through the absent notes' mask (see `working`). */
  #masked(inner: WorkingFolder): WorkingFolder {
    const hidden = async (id: NoteId) => (await this.absentRecorded()).has(id);
    return {
      revision: () => inner.revision(),
      pathOf: (id) => inner.pathOf(id),
      scan: () => inner.scan(),
      readFile: (path) => inner.readFile(path),
      respell: (to) => inner.respell(to),
      resume: () => inner.resume(),
      list: async () => {
        const recorded = await this.absentRecorded();
        const all = await inner.list();
        return recorded.size === 0 ? all : all.filter((e) => !recorded.has(e.id));
      },
      stat: async (id) => ((await hidden(id)) ? undefined : inner.stat(id)),
      read: async (id) => ((await hidden(id)) ? undefined : inner.read(id)),
      remove: async (id) => ((await hidden(id)) ? false : inner.remove(id)),
      write: async (id, stored, options) => {
        const entry = await inner.write(id, stored, options);
        await this.#arrived(id);
        return entry;
      },
    };
  }

  /**
   * The ids among `ids` this copy placed itself: a name entry creating the
   * note in a folder, under this copy's client id. A note it placed had its
   * text here (or still has), so it is never absent.
   */
  async createdHere(ids: Iterable<NoteId>): Promise<Set<NoteId>> {
    const wanted = new Set(ids);
    const out = new Set<NoteId>();
    if (wanted.size === 0) return out;
    for (const e of await this.stores.events.names()) {
      const r = e.record;
      if (
        r.op === 'create' &&
        r.object === 'note' &&
        r.parent !== null &&
        wanted.has(r.id) &&
        e.client === this.config.clientId
      ) {
        out.add(r.id);
      }
    }
    return out;
  }

  /** True when a placed note's path is one sync stores text for here (it has a role, not excluded). */
  #holdsText(path: string): boolean {
    const role = this.roleAt(path);
    return role !== null && role !== 'excluded';
  }

  /**
   * Placed notes with no text here that this copy did not place itself
   * (`NoteAbsence`), by id, at their paths. `missing` is a working folder's
   * scan (notes whose file is gone), when the caller has one.
   */
  async findAbsent(
    missing?: readonly { id: NoteId; path: string }[],
  ): Promise<Map<NoteId, string>> {
    const { table } = await this.names();
    const candidates = new Map<NoteId, string>();
    const placedPath = (id: NoteId): string | null => {
      const e = table.get(id);
      if (!e || e.id !== id || e.object !== 'note') return null;
      const path = table.path(id);
      return path !== null && this.#holdsText(path) ? path : null;
    };
    if (this.rawWorking) {
      const scanned = missing ?? (await this.rawWorking.scan()).missing;
      for (const m of scanned) {
        const path = placedPath(m.id);
        if (path !== null) candidates.set(m.id, path);
      }
      for (const id of await this.absentRecorded()) {
        const path = placedPath(id);
        if (path !== null) candidates.set(id, path);
      }
    } else {
      // Indexed notes have text. The rest are read (a store may offer
      // nothing but `read`, as the server's snapshot for reads without its lock).
      const indexed = new Set((await this.stores.notes.listNotes()).map((n) => n.id));
      for (const n of table.notes()) {
        if (indexed.has(n.id)) continue;
        const path = placedPath(n.id);
        if (path !== null && (await this.text.read(n.id)) === undefined) {
          candidates.set(n.id, path);
        }
      }
    }
    for (const id of await this.createdHere(candidates.keys())) candidates.delete(id);
    return candidates;
  }

  /** True when the note is placed here, has no text here, and this copy did not place it (`NoteAbsence`). */
  async isAbsent(id: NoteId): Promise<boolean> {
    const { table } = await this.names();
    const e = table.get(id);
    if (!e || e.id !== id || e.object !== 'note') return false;
    const path = table.path(id);
    if (path === null || !this.#holdsText(path)) return false;
    if (this.rawWorking) {
      if ((await this.absentRecorded()).has(id)) return true;
      if ((await this.text.stat(id)) !== undefined) return false;
    } else if ((await this.text.read(id)) !== undefined) return false;
    return !(await this.createdHere([id])).has(id);
  }

  /** The `text-absent` error for a note, saying what the person can do. */
  absentError(path: string, doing: 'read' | 'save' | 'delete'): EngineError {
    const why =
      'its name came through sync but its text has not: a note over 2 MB does not sync and stays on the device that has it, or the text has not arrived yet (sync again)';
    const what =
      doing === 'read'
        ? `the text of ${path} is not on this device`
        : doing === 'save'
          ? `${path} cannot be saved here: this device never had its text, so saving would replace a version it has not seen`
          : `${path} cannot be deleted here: this device never had its text, and the device that has it would lose it unseen`;
    return new EngineError('text-absent', `${what}; ${why}`, path);
  }

  /**
   * A working folder's file at an absent note's path, as the stored form it
   * reads back to; undefined when there is none.
   */
  async strayFile(id: NoteId): Promise<string | undefined> {
    const raw = this.rawWorking;
    if (!raw || !(await this.absentRecorded()).has(id)) return undefined;
    const path = await raw.pathOf(id);
    if (path === null) return undefined;
    const visible = await raw.readFile(path);
    if (visible === undefined) return undefined;
    const { table } = await this.names();
    return readBack(visible, table, id, this.readBackOptions(table)).text;
  }

  // --- Config and roles

  /** Replaces the config (a move rewrote role patterns), records it, and tells the host. */
  async setConfig(config: BrainConfig): Promise<void> {
    this.config = parseBrainConfig(JSON.parse(serializeBrainConfig(config)) as object);
    this.classifier = markdown.createRoleClassifier(this.config.roles);
    // Which notes are excluded follows the roles.
    this.#excludedLinks = new WeakMap();
    this.#excludedHead = null;
    await this.stores.meta.set(META_APPLIED_CONFIG, serializeBrainConfig(this.config));
    await this.onConfigChange?.(this.config);
  }

  /** A path's role, `'excluded'`, or null for none. */
  roleAt(path: string): NoteRole | 'excluded' | null {
    return this.classifier.classify(path)?.role ?? null;
  }

  /** The role of a note path, or an EngineError for excluded and role-less paths. */
  roleOf(path: string): NoteRole {
    const role = this.roleAt(path);
    if (role === 'excluded') {
      throw new EngineError('excluded', 'that path is excluded from somememos', null);
    }
    if (role === null) {
      throw new EngineError('not-found', `${path} has no role in this brain's config`, path);
    }
    return role;
  }

  /** True when an object's current path is in excluded territory (a folder: anything inside it would be). */
  isExcludedObject(view: NameView, id: string): boolean {
    const entry = view.get(id);
    if (!entry) return false;
    let path = view.path(entry.id);
    if (path === null) {
      // An unplaced note: excluded when its name reads as an excluded path.
      if (entry.object !== 'note' || entry.name === null) return false;
      path = markdown.isMarkdownPath(entry.name) ? entry.name : `${entry.name}.md`;
      return this.roleAt(path) === 'excluded';
    }
    if (entry.object === 'folder') return this.roleAt(`${path}/x.md`) === 'excluded';
    return this.roleAt(path) === 'excluded';
  }

  // --- Names

  /**
   * The effective names. Cheap when nothing changed, and when only local
   * pending entries were appended (`NamesReplay`): the table is then updated
   * in place, so a caller that must keep the names as they were takes
   * `table.snapshot()`.
   */
  async names(): Promise<Names> {
    return this.#refresh(false);
  }

  /**
   * Rebuilds the effective names from the whole log (after settling name
   * entries, which can reorder them). `forked` is true when the new head does
   * not descend from the old one (a sync reordered pending records).
   */
  async refreshNames(): Promise<Names & { readonly forked: boolean }> {
    const n = await this.#refresh(true);
    return { ...n, forked: this.#lastForked };
  }

  #lastForked = false;

  async #refresh(full: boolean): Promise<Names> {
    const r = await this.#replay.refresh(this.stores.events, this.stores.names, { full });
    this.#lastForked = r.forked;
    const cached = this.#names;
    if (cached && cached.table === r.table && cached.head === r.head) return cached;
    this.#names = { table: r.table, head: r.head };
    return this.#names;
  }

  invalidateNames(): void {
    this.#replay.invalidate();
    this.#names = null;
  }

  /** The names as of `revision` (any stored revision; 0 is the empty table). */
  async viewAt(revision: number | undefined): Promise<NameView> {
    const n = await this.names();
    if (revision === undefined || revision === n.head) return n.table;
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new EngineError('invalid-argument', `not a names revision: ${String(revision)}`);
    }
    if (revision === 0) return new NameTable();
    if (n.table.hasRevision(revision)) return n.table.asOf(revision);
    try {
      return await namesAt(this.stores.names, revision);
    } catch {
      throw new EngineError('invalid-argument', `names revision ${revision} is not known here`);
    }
  }

  /**
   * Appends name records as pending local entries, after checking each one
   * applies on top of the current names (else an EngineError, nothing
   * written); then refreshes the names and brings a working folder to them.
   */
  async appendNames(records: readonly NameRecord[], path: string | null = null): Promise<Names> {
    if (records.length === 0) return this.names();
    const { table } = await this.names();
    // Check against the head, in order, leaving the table as it is.
    const trial = table.tryApply(records, table.revision + 1);
    if (!trial.ok) throw nameError(trial.rejection, path);
    const time = this.now();
    const entries: NameInput[] = records.map((record) => ({
      id: newId(),
      kind: 'name',
      record,
      time,
      client: this.config.clientId,
    }));
    await this.stores.events.append(entries, { now: time });
    const names = await this.names();
    await this.syncWorking();
    return names;
  }

  /**
   * The records that create a note at `path` (with any missing folders): it
   * claims the unplaced note with its name (a dangling target or a deleted
   * note) if there is one (PLAN.md section 4), else gets a new id.
   */
  createRecords(view: NameView, path: string): { id: NoteId; records: NameRecord[] } {
    const name = markdown.stripMd(markdown.baseName(path));
    const folders = ensureFolders(view, markdown.dirName(path), this.newId);
    if (!folders.ok) throw nameError(folders.rejection, path);
    const claimed = view
      .danglingByKey(normalizeDanglingKey(name))
      .find((id) => view.get(id)?.parent === null);
    const id = claimed ?? this.newId('note');
    return { id, records: [...folders.records, createNoteRecord(id, folders.folder, name)] };
  }

  // --- Reading text back

  /** Links into excluded territory are kept as typed (PLAN.md section 4). */
  #excluded(view: NameView): ExcludedLinks {
    const snap = view.snapshot();
    const head = this.#excludedHead;
    if (head && head.lineage === snap.lineage && head.files === this.#excludedFiles) {
      if (head.revision === snap.revision) return head.links;
      if (head.revision < snap.revision) {
        // The same names, moved on: look again only at what changed.
        for (const id of affectedNotes(snap, snap.changedSince(head.revision))) {
          const was = head.paths.get(id);
          const p = snap.get(id)?.id === id ? snap.path(id) : null;
          const now = p !== null && this.roleAt(p) === 'excluded' ? p : undefined;
          if (was === now) continue;
          if (was !== undefined) {
            head.links.delete(was);
            head.paths.delete(id);
          }
          if (now !== undefined) {
            head.links.add(now);
            head.paths.set(id, now);
          }
        }
        head.revision = snap.revision;
        return head.links;
      }
    }
    let e = this.#excludedLinks.get(snap);
    if (!e) {
      const paths = new Map<NoteId, string>();
      for (const n of snap.notes()) {
        const p = snap.path(n.id);
        if (p !== null && this.roleAt(p) === 'excluded') paths.set(n.id, p);
      }
      e = new ExcludedLinks((p) => this.roleAt(p), [...this.#excludedFiles, ...paths.values()]);
      this.#excludedLinks.set(snap, e);
      if (!head || head.lineage !== snap.lineage || head.revision < snap.revision) {
        // Kept for the next revisions; its own copy, since it changes in place.
        this.#excludedHead = {
          lineage: snap.lineage,
          revision: snap.revision,
          files: this.#excludedFiles,
          paths,
          links: new ExcludedLinks(
            (p) => this.roleAt(p),
            [...this.#excludedFiles, ...paths.values()],
          ),
        };
      }
    }
    return e;
  }

  /** `readBack` options for this brain: new ids from `newId`, excluded links kept. */
  readBackOptions(view: NameView, extra: Partial<ReadBackOptions> = {}): ReadBackOptions {
    const excluded = keepExcludedTargets(this.#excluded(view));
    return {
      newId: this.newId,
      // A link into excluded territory makes no new object (no name of an
      // excluded note is ever created). One that finds a note the table
      // already has (excluded after it was made) keeps its id, so a folder
      // becoming excluded never changes the stored form of a note linking
      // into it.
      keepTarget: (target, source) =>
        excluded(target, source) && resolveTarget(view, target, source).kind !== 'id',
      ...extra,
    };
  }

  // --- Text

  /**
   * A note's stored form, or undefined when it has none. For a working
   * folder, the file is read back at the current names; dangling targets it
   * names for the first time are created (as pending name entries) unless
   * `createNames` is false.
   */
  async loadStored(id: NoteId, createNames = true): Promise<string | undefined> {
    const working = this.working;
    if (!working) return this.text.read(id);
    await this.syncWorking();
    if ((await this.absentRecorded()).has(id)) return undefined;
    const path = await working.pathOf(id);
    if (path === null) return undefined;
    const visible = await working.readFile(path);
    if (visible === undefined) return undefined;
    const { table } = await this.names();
    const back = readBack(visible, table, id, this.readBackOptions(table));
    if (back.records.length > 0 && createNames) {
      await this.appendNames(back.records);
      const again = await this.names();
      return readBack(visible, again.table, id, this.readBackOptions(again.table)).text;
    }
    return back.text;
  }

  /** The stored form's hash, or null when the note has no text. */
  async storedHash(id: NoteId): Promise<string | null> {
    const entry = await this.text.stat(id);
    if (!entry) return null;
    // A working folder knows a file's stored hash only while the file is untouched.
    if (entry.hash !== undefined) return entry.hash;
    const stored = await this.loadStored(id, false);
    return stored === undefined ? null : contentHash(stored);
  }

  /** Writes a note's stored form (a working folder renders it at the current names). */
  async writeStored(id: NoteId, stored: string, mtime: number): Promise<TextEntry> {
    if (this.working) await this.syncWorking();
    return this.text.write(id, stored, { mtime });
  }

  async removeText(id: NoteId): Promise<boolean> {
    if (this.working) await this.syncWorking();
    return this.text.remove(id);
  }

  /** Brings a working folder to the current names (a respell); null when it is there already, or there is none. */
  async syncWorking(): Promise<RespellReport | null> {
    const working = this.working;
    if (!working) return null;
    const { head } = await this.names();
    if ((await working.revision()) === head) return null;
    this.lastRespell = await working.respell(head);
    return this.lastRespell;
  }

  /**
   * The working-folder step before a pass: respell to the current names;
   * adopt unknown files as new notes, unless a known file is missing at the
   * same time (then both are only reported; PLAN.md section 4), except
   * unknown files inside `force` (a commit naming them); and read back
   * changed files once, so the dangling targets they name exist before the
   * pass reads them.
   */
  async prepareWorking(force: readonly string[] = [], changedIds: readonly NoteId[] = []) {
    const working = this.working;
    const none: WorkingStep = { unknown: [], missing: [], adopted: [] };
    if (!working) return none;
    await this.syncWorking();
    const scan = await working.scan();
    const excluded: string[] = [];
    const candidates: string[] = [];
    for (const path of scan.unknown) {
      if (!markdown.isMarkdownPath(path)) continue;
      const role = this.roleAt(path);
      if (role === 'excluded') excluded.push(path);
      else if (role !== null && markdown.normalizePath(path) === path) candidates.push(path);
    }
    if (excluded.join('\0') !== this.#excludedFiles.join('\0')) {
      this.#excludedFiles = excluded;
      this.#excludedHead = null;
    }
    // A note whose text never reached this device is not missing: it never
    // had a file here. It is recorded, so that a file made at its path later
    // is not taken for its text.
    const absent = await this.findAbsent(scan.missing);
    await this.#recordAbsent(new Set(absent.keys()));
    const missing = scan.missing.filter(
      (m) => this.roleAt(m.path) !== 'excluded' && !absent.has(m.id),
    );
    const forced = (p: string) => force.some((f) => pathCovers(f, p));
    const adopt = missing.length === 0 ? candidates : candidates.filter(forced);
    const adopted: { id: NoteId; path: string }[] = [];
    // Every adoption is planned on one copy of the names, then appended at
    // once: one names refresh and one respell for the whole scan.
    if (adopt.length > 0) {
      const plan = (await this.names()).table.clone();
      const records: NameRecord[] = [];
      for (const path of adopt) {
        if (plan.lookup(path) !== undefined) continue;
        try {
          const c = this.createRecords(plan, path);
          const trial = plan.tryApply(c.records, plan.revision + 1);
          // A file whose name the table cannot hold (taken under case
          // folding, say) stays unknown.
          if (!trial.ok) continue;
          for (const r of c.records) plan.apply(r, plan.revision + 1);
          records.push(...c.records);
          adopted.push({ id: c.id, path });
        } catch (error) {
          if (!(error instanceof EngineError)) throw error;
        }
      }
      await this.appendNames(records);
    }
    const unknown = candidates.filter((p) => !adopted.some((a) => a.path === p));
    // Read back changed files once, creating the dangling targets they name.
    const prints = await readFingerprints(this.stores.indexMeta);
    const wanted = new Set(changedIds);
    for (const a of adopted) wanted.add(a.id);
    for (const entry of await working.list()) {
      if (wanted.has(entry.id) || prints[entry.id] !== contentFingerprint(entry)) {
        if (entry.hash !== undefined && prints[entry.id] !== undefined && !wanted.has(entry.id)) {
          continue; // respelled, not edited: its stored form is known
        }
        await this.loadStored(entry.id);
      }
    }
    return { unknown, missing, adopted };
  }

  // --- The index pass and change records

  /** Runs the working-folder step and an index pass at the current names. */
  async pass(
    opts: IndexOptions & {
      readonly record?: boolean;
      readonly force?: readonly string[];
      /**
       * The engine's own write: only the notes it touched (and those the
       * names change reaches) need indexing (`IndexPassOptions.only`). A
       * working folder always gets a full pass, since its files change
       * outside somememos.
       */
      readonly only?: boolean;
    } = {},
  ): Promise<IndexSummary> {
    const step = await this.prepareWorking(opts.force ?? [], opts.ids ?? []);
    const { table, head } = await this.names();
    const summary = await runIndexPass({
      stores: this.stores,
      text: this.text,
      config: this.config,
      classifier: this.classifier,
      now: this.now,
      names: table,
      namesRevision: head,
      namesAt: (rev) => this.viewAt(rev),
      load: (id) => this.loadStored(id),
      keep: step.missing.map((m) => m.id),
      ...(opts.rebuild ? { rebuild: true } : {}),
      ...(opts.ids && opts.ids.length > 0 ? { ids: opts.ids } : {}),
      ...(opts.renamed && opts.renamed.length > 0 ? { renamed: opts.renamed } : {}),
      ...(opts.record === false ? { record: false } : {}),
      ...(opts.only && !this.working ? { only: true } : {}),
    });
    return { ...summary, unknown: step.unknown, missing: step.missing, adopted: step.adopted };
  }

  /**
   * Appends one change record for `notes` and drops them from the
   * uncommitted list, unless `keepUncommitted`: a move or a link changes
   * names, not text, so an edit still waiting for its own commit stays
   * waiting (it is not recorded under the move's message).
   */
  async recordChange(
    notes: readonly NoteId[],
    message: string | null | undefined,
    conflictOf: NoteId | null = null,
    keepUncommitted = false,
  ): Promise<ChangeRecord> {
    const msg = message?.trim() ? message.trim() : null;
    const input: ChangeInput = {
      id: newId(),
      time: this.now(),
      client: this.config.clientId,
      message: msg,
      op: changeOp(msg, this.config.changeOps),
      notes: normalizeChangeNotes(notes),
      conflictOf,
    };
    await this.stores.events.appendChanges([input]);
    const covered = new Set(keepUncommitted ? [] : input.notes);
    if (covered.size > 0)
      await writeUncommitted(
        this.stores.meta,
        (await readUncommitted(this.stores.meta)).filter((p) => !covered.has(p)),
      );
    const stored = (await this.stores.events.changes({ since: input.time, limit: 50 })).find(
      (c) => c.id === input.id,
    );
    return stored ?? { ...input, conflictOf, seq: 0 };
  }
}

/** Whether `path` is `filter` or lies inside the folder `filter` (`''` is the whole brain). */
export function pathCovers(filter: string, path: string): boolean {
  const f = filter.replace(/\/+$/, '');
  return f === '' || path === f || path.startsWith(`${f}/`);
}
