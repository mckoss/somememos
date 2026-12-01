// The brain engine (IMPLEMENTATION.md tasks 2.0, 2.2 and I.2): one object
// over a brain's stores and text that every host calls. Notes are objects
// with permanent ids and names in the name table (PLAN.md section 4,
// "Identity"): hosts see visible text, the engine stores the stored form and
// reads visible text back against the names it was rendered at. The CLI runs
// it over SQLite and a working folder, the web app's worker over SQLite in
// the browser, the server over Postgres and its git repository. Isomorphic.

import { firstIndexedAt, addPendingRemote, readUncommitted } from '../indexing/state.js';
import { matchesAllClauses, parseQuery } from '../keyword/query.js';
import * as markdown from '../markdown/index.js';
import { normalizeDanglingKey } from '../markdown/resolve.js';
import { ROOT_FOLDER_ID, isNoteId, isObjectId } from '../names/ids.js';
import {
  createFolderRecord,
  createLinkRecord,
  createNoteRecord,
  deleteRecord,
  moveRecord,
  newNameProblem,
  renameRecord,
  retargetRecord,
  type NameRecord,
} from '../names/records.js';
import { isSlug } from '../names/slug.js';
import { ensureFolders, type NameView } from '../names/table.js';
import { linkSpelling, readBack, render } from '../names/text.js';
import { decayed } from '../ranking/decayed.js';
import { isRankMode, rankingParamsFromConfig, type RankMode } from '../ranking/params.js';
import type { RankedResult } from '../ranking/rank.js';
import { rankActivation, rankSearch } from '../ranking/stores.js';
import { foldOptions } from '../storage/config.js';
import { contentHash } from '../storage/content.js';
import {
  convertV1,
  type ConvertV1Report,
  type V1Change,
  type V1LogEntry,
} from '../storage/convert-v1.js';
import { foldWithNames } from '../storage/fold.js';
import type {
  ChangeInput,
  ChangeRecord,
  EventInput,
  LogInput,
  NameInput,
  NoteId,
  NoteRecord,
} from '../storage/types.js';
import { newId } from '../storage/validate.js';
import { folderPathProblem } from '../sync/protocol.js';
import { updateRemoved } from '../sync/state.js';
import { BrainContext, nameError, pathCovers, type EngineOptions } from './context.js';
import { localDate } from './dates.js';
import { buildTree, treeDepth } from './tree.js';
import {
  AGENTS_STARTER_TEXT,
  GUIDANCE_PLACES,
  guidanceStatus,
  instructionsNote,
  skillsIn,
  guideNotesIn,
  withGuidePatterns,
} from './guidance.js';
import { applyConfigChange } from './reconfigure.js';
import { createSyncMethods } from './sync.js';
import {
  EXPORT_FORMAT_VERSION,
  EngineError,
  type ChangeOptions,
  type ChangeView,
  type CommitOptions,
  type CommitResult,
  type DanglingView,
  type DeleteResult,
  type DiaryEntry,
  type DiaryPath,
  type Engine,
  type EngineStatus,
  type ExportRecord,
  type Finite,
  type FolderView,
  type GuidanceResult,
  type GuideEntry,
  type GuideInstructions,
  type GuideOptions,
  type GuideView,
  type ImportResult,
  type LinkObjectView,
  type LinkResult,
  type LinkView,
  type ListOptions,
  type LogOptions,
  type MoveOptions,
  type MoveResult,
  type NameEntryView,
  type NoteAbsence,
  type NoteName,
  type NoteTitle,
  type NoteView,
  type ReadNoteOptions,
  type ResultView,
  type SaveNoteOptions,
  type SaveResult,
  type SearchOptions,
  type SearchResponse,
  type TreeNote,
  type TreeOptions,
  type TreeView,
} from './types.js';

export { META_APPLIED_CONFIG, pathCovers, type EngineOptions } from './context.js';

/** Results per search or list when no limit is given. */
export const DEFAULT_RESULT_LIMIT = 20;

/** Deep copy with every non-finite number replaced by null (`Finite<T>`). */
export function finite<T>(value: T): Finite<T> {
  if (typeof value === 'number') return (Number.isFinite(value) ? value : null) as Finite<T>;
  if (Array.isArray(value)) return value.map((v) => finite(v)) as Finite<T>;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = finite(v);
    return out as Finite<T>;
  }
  return value as Finite<T>;
}

export { localDate } from './dates.js';

/**
 * A brain-relative note path, normalized (`./` and `..` applied, no leading
 * `/`), or an `EngineError('invalid-path')`.
 */
export function normalizeNotePath(path: string): string {
  if (typeof path !== 'string' || path.trim() === '' || path.startsWith('/')) {
    throw new EngineError('invalid-path', `not a brain-relative path: ${JSON.stringify(path)}`);
  }
  const normalized = markdown.normalizePath(path);
  if (normalized === null || normalized === '' || !markdown.isMarkdownPath(normalized)) {
    throw new EngineError('invalid-path', `not a markdown note path inside the brain: ${path}`);
  }
  return normalized;
}

/** A brain-relative folder path, normalized, or an `EngineError('invalid-path')`. */
export function normalizeFolderPath(path: string): string {
  const normalized =
    typeof path === 'string' && !path.startsWith('/') ? markdown.normalizePath(path) : null;
  if (normalized === null || normalized === '' || folderPathProblem(normalized) !== null) {
    throw new EngineError('invalid-path', `not a folder path inside the brain: ${String(path)}`);
  }
  return normalized;
}

function isDateString(value: string): boolean {
  return markdown.parseCalendarDate(value) !== null;
}

/** The literal folder a role pattern names first (`memos/` → `memos`), with the rest. */
function rewritePattern(pattern: string, from: string, to: string): string {
  const lead = /^(?:\.\/|\/)*/.exec(pattern)?.[0] ?? '';
  const rest = pattern.slice(lead.length);
  if (rest === from) return lead + to;
  if (rest.startsWith(`${from}/`)) return lead + to + rest.slice(from.length);
  return pattern;
}

const byPath = <T extends { path: string | null; id: string }>(a: T, b: T): number => {
  const pa = a.path ?? '￿';
  const pb = b.path ?? '￿';
  return pa < pb ? -1 : pa > pb ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/** Parses `events.jsonl` text into records (blank lines skipped). */
export function parseExport(text: string): ExportRecord[] {
  const out: ExportRecord[] = [];
  text.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new EngineError(
        'invalid-argument',
        `line ${i + 1} is not JSON: ${(error as Error).message}`,
      );
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new EngineError('invalid-argument', `line ${i + 1} is not a JSON object`);
    }
    out.push(value as ExportRecord);
  });
  return out;
}

/** True when exported records are version 1 (no format line, paths for items, rename records). */
function isVersion1(records: readonly ExportRecord[]): boolean {
  if (records.length === 0) return false;
  if ((records[0] as { type?: unknown }).type === 'format') return false;
  return true;
}

/** Creates the engine for one brain. The host owns `stores` and `text` and closes them. */
export function createEngine(options: EngineOptions): Engine {
  const ctx = new BrainContext(options);
  const { stores } = ctx;
  const now = ctx.now;
  let rankingInput = rankingParamsFromConfig(ctx.config);

  // Calls run one at a time, in order.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };

  /** A blog post's publish state, read from its front matter; null for other roles. */
  const publishedOf = async (note: NoteRecord): Promise<boolean | null> => {
    if (note.role !== 'blog') return null;
    const stored = await ctx.loadStored(note.id, false);
    return stored === undefined ? false : markdown.isPublished(stored);
  };

  /** A note named by id or path, at `view`. */
  interface Resolved {
    readonly id: NoteId;
    /** The path asked for (the link's path when through a link), or the note's path. */
    readonly path: string;
    /** The note's own path; null when it is not placed. */
    readonly notePath: string | null;
    /** True when the path named a link. */
    readonly viaLink: boolean;
  }

  /**
   * Resolves a note reference. A path is checked for its role first (an
   * excluded path is refused before anything is looked up). `missing: true`
   * returns null for a path that names nothing.
   */
  function resolveNote(view: NameView, ref: string): Resolved;
  function resolveNote(view: NameView, ref: string, missing: true): Resolved | null;
  function resolveNote(view: NameView, ref: string, missing = false): Resolved | null {
    if (typeof ref === 'string' && isNoteId(ref)) {
      const entry = view.get(ref);
      if (!entry || entry.object !== 'note') {
        throw new EngineError('not-found', `no note with the id ${ref}`, ref);
      }
      const notePath = view.path(entry.id);
      return { id: entry.id, path: notePath ?? ref, notePath, viaLink: false };
    }
    const path = normalizeNotePath(ref);
    ctx.roleOf(path);
    const found = view.lookup(path);
    if (found === undefined) {
      if (missing) return null;
      throw new EngineError('not-found', `no note at ${path}`, path);
    }
    const entry = view.get(found);
    if (entry?.object === 'link') {
      const note = view.noteFor(found);
      if (note === undefined)
        throw new EngineError('not-found', `the link ${path} is broken`, path);
      return { id: note, path, notePath: view.path(note), viaLink: true };
    }
    if (entry?.object !== 'note') throw new EngineError('not-found', `no note at ${path}`, path);
    return {
      id: entry.id,
      path: view.path(entry.id) ?? path,
      notePath: view.path(entry.id),
      viaLink: false,
    };
  }

  /** A link whose note is excluded is that note's second name: it is not changed from outside. */
  const refuseExcludedLink = (view: NameView, link: { readonly target?: string }): void => {
    if (
      typeof link.target === 'string' &&
      ctx.isExcludedObject(view, view.resolveAlias(link.target))
    ) {
      throw new EngineError('excluded', 'that path is excluded from somememos', null);
    }
  };

  /** An object (note, folder or link) named by id or path. */
  const resolveObject = (view: NameView, ref: string): string => {
    if (typeof ref === 'string' && isObjectId(ref)) {
      const entry = view.get(ref);
      if (!entry || entry.parent === null)
        throw new EngineError('not-found', `no object ${ref}`, ref);
      return entry.id;
    }
    if (typeof ref !== 'string' || ref.trim() === '') {
      throw new EngineError('invalid-path', 'an object is named by its id or its path');
    }
    const path = markdown.isMarkdownPath(ref) ? normalizeNotePath(ref) : normalizeFolderPath(ref);
    if (markdown.isMarkdownPath(path)) ctx.roleOf(path);
    const found = view.lookup(path);
    if (found === undefined) throw new EngineError('not-found', `nothing at ${path}`, path);
    return found;
  };

  const noteName = (view: NameView, id: NoteId): NoteName => ({ id, path: view.path(id) });

  const view = async (
    results: readonly RankedResult[],
    mode: RankMode,
    query: string | null,
  ): Promise<SearchResponse> => {
    const at = now();
    const { table } = await ctx.names();
    const notes = new Map<string, NoteRecord>();
    const published = new Map<string, boolean | null>();
    for (const r of results) {
      if (r.dangling || notes.has(r.item)) continue;
      const n = await stores.notes.getNote(r.item);
      if (n) {
        notes.set(r.item, n);
        published.set(r.item, await publishedOf(n));
      }
    }
    return {
      mode,
      query,
      at,
      results: results.map((r): ResultView => {
        const note = notes.get(r.item);
        return {
          item: r.item,
          path: r.dangling ? null : (note?.path ?? table.path(r.item)),
          dangling: r.dangling,
          title: r.dangling ? (table.get(r.item)?.name ?? r.title) : (note?.title ?? r.title),
          role: note?.role ?? null,
          date: note?.date ?? null,
          published: r.dangling ? null : (published.get(r.item) ?? null),
          sectionId: r.sectionId,
          heading: r.heading,
          snippet: r.snippet,
          rankKey: Number.isFinite(r.rankKey) ? r.rankKey : null,
          components: finite(r.components),
          now: finite(decayed(r.components, at, ctx.config.halfLives)),
        };
      }),
    };
  };

  const checkMode = (mode: unknown): RankMode => {
    if (!isRankMode(mode)) {
      throw new EngineError('invalid-argument', `unknown mode: ${String(mode)}`);
    }
    return mode;
  };

  const checkLimit = (limit: number | undefined): number => {
    const n = limit ?? DEFAULT_RESULT_LIMIT;
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new EngineError('invalid-argument', `limit must be an integer >= 0, not ${limit}`);
    }
    return n;
  };

  /** Dangling targets: unplaced notes that notes link to. */
  const danglingSet = async (): Promise<Set<string>> =>
    new Set((await stores.notes.danglingTargets()).map((d) => d.id));

  const listImpl = async (mode: RankMode, limit: number): Promise<SearchResponse> => {
    const ranked = await rankActivation(stores, mode, {
      ...rankingInput,
      limit,
      dangling: await danglingSet(),
    });
    return view(ranked, mode, null);
  };

  const diaryPathImpl = (date: string | undefined): { path: string; date: string } => {
    const pattern = ctx.classifier.datedPatterns[0];
    if (pattern === undefined) {
      throw new EngineError(
        'no-dated-pattern',
        'this brain declares no dated pattern; add one to "roles" in its config, e.g. "dated": ["diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md"]',
      );
    }
    const day = date ?? localDate(now());
    if (!isDateString(day)) {
      throw new EngineError('invalid-argument', `not a calendar date like 2026-01-31: ${day}`);
    }
    let path: string;
    try {
      path = markdown.renderDatedPath(pattern, day);
    } catch (error) {
      throw new EngineError(
        'no-dated-pattern',
        `the first dated pattern '${pattern}' cannot name an entry: ${(error as Error).message}`,
      );
    }
    if (ctx.roleAt(path) !== 'dated') {
      throw new EngineError(
        'no-dated-pattern',
        `the first dated pattern '${pattern}' names a path whose role is not dated; check the roles in the config`,
      );
    }
    return { path, date: day };
  };

  // --- Writing a note

  interface WriteInput {
    readonly id: NoteId;
    /** Name records to append first (a create, its folders, new dangling targets). */
    readonly records: readonly NameRecord[];
    readonly stored: string;
    readonly path: string;
    readonly created: boolean;
    readonly message: string | null | undefined;
    /** Record the write as coming from elsewhere (not uncommitted, no events). */
    readonly quiet?: boolean;
    /** Skip the change record. */
    readonly noChange?: boolean;
  }

  const writeNote = async (w: WriteInput) => {
    await ctx.appendNames(w.records, w.path);
    const hash = await contentHash(w.stored);
    if (w.quiet) await addPendingRemote(stores.meta, { [w.id]: hash });
    const written = await ctx.writeStored(w.id, w.stored, now());
    return stores.indexTransaction(async () => {
      const index = await ctx.pass({ ids: [w.id], only: true });
      const change = w.noChange ? null : await ctx.recordChange([w.id], w.message);
      const { head, table } = await ctx.names();
      return {
        hash,
        mtime: written.mtime,
        index,
        change,
        namesRevision: head,
        path: table.path(w.id) ?? w.path,
      };
    });
  };

  /** Visible text read back for a save: the stored form and the records it needs. */
  const readBackFor = async (
    visible: string,
    asOf: number | undefined,
    source: { id: NoteId | null; path: string; created: { id: NoteId; key: string } | null },
  ): Promise<{ stored: string; records: NameRecord[] }> => {
    const { table: head } = await ctx.names();
    const at = await ctx.viewAt(asOf);
    const created = source.created;
    const sourceRef = source.id !== null && at.get(source.id)?.parent ? source.id : source.path;
    const back = readBack(
      visible,
      at,
      sourceRef,
      ctx.readBackOptions(at, {
        danglingId: (key) => {
          if (created && key === created.key) return created.id;
          return (
            head.danglingByKey(key).find((id) => head.get(id)?.parent === null) ?? ctx.newId('note')
          );
        },
      }),
    );
    const records = back.records.filter(
      (r) => head.get(r.id) === undefined && (created === null || r.id !== created.id),
    );
    return { stored: back.text, records };
  };

  const saveImpl = async (
    ref: string,
    input: { visible: string } | { stored: string },
    opts: SaveNoteOptions,
  ): Promise<SaveResult> => {
    const { table } = await ctx.names();
    const found = resolveNote(table, ref, true);
    let id: NoteId;
    let path: string;
    let createRecords: NameRecord[] = [];
    let created: { id: NoteId; key: string } | null = null;
    if (found) {
      if (found.notePath === null) {
        // An unplaced note by id (a dangling target or a deleted note): only
        // a path places it, given as `placeAt` (a restore), keeping its id.
        if (opts.placeAt === undefined) {
          throw new EngineError('not-found', 'that note has no folder; save it by path', ref);
        }
        if (ctx.isExcludedObject(table, found.id)) {
          throw new EngineError('excluded', 'that path is excluded from somememos', null);
        }
        path = normalizeNotePath(opts.placeAt);
        const folders = ensureFolders(table, markdown.dirName(path), ctx.newId);
        if (!folders.ok) throw nameError(folders.rejection, path);
        createRecords = [
          ...folders.records,
          createNoteRecord(found.id, folders.folder, markdown.stripMd(markdown.baseName(path))),
        ];
        id = found.id;
      } else {
        id = found.id;
        path = found.notePath;
      }
    } else {
      path = normalizeNotePath(ref);
      const c = ctx.createRecords(table, path);
      id = c.id;
      createRecords = c.records;
      created = { id, key: normalizeDanglingKey(markdown.stripMd(markdown.baseName(path))) };
    }
    const role = ctx.roleOf(path);
    const currentStored = createRecords.length > 0 ? undefined : await ctx.loadStored(id);
    // A note whose text never reached this device is never saved over here:
    // that would make a version of a text this device has not seen.
    if (currentStored === undefined && createRecords.length === 0 && (await ctx.isAbsent(id))) {
      throw ctx.absentError(path, 'save');
    }
    const currentHash = currentStored === undefined ? null : await contentHash(currentStored);
    let stored: string;
    let dangling: NameRecord[] = [];
    if ('visible' in input) {
      const back = await readBackFor(input.visible, opts.asOf, {
        id: createRecords.length > 0 ? null : id,
        path,
        created,
      });
      stored = back.stored;
      dangling = back.records;
    } else {
      stored = input.stored;
    }
    if (opts.baseHash !== undefined && opts.baseHash !== currentHash) {
      const names = await ctx.names();
      return {
        status: 'conflict',
        id: createRecords.length > 0 ? null : id,
        path,
        baseHash: opts.baseHash,
        currentHash,
        currentText: currentStored === undefined ? null : render(currentStored, names.table),
        namesRevision: names.head,
      };
    }
    const hash = await contentHash(stored);
    if (currentHash !== null && currentHash === hash && dangling.length === 0) {
      return { status: 'unchanged', id, path, hash };
    }
    if (role === 'source' && currentHash !== null) {
      throw new EngineError(
        'source-immutable',
        `${path} is a source; sources are immutable once they exist`,
        path,
      );
    }
    const w = await writeNote({
      id,
      records: [...createRecords, ...dangling],
      stored,
      path,
      created: currentHash === null,
      message: opts.message,
    });
    return {
      status: 'saved',
      id,
      path: w.path,
      hash: w.hash,
      created: currentHash === null,
      mtime: w.mtime,
      namesRevision: w.namesRevision,
      change: w.change as NonNullable<typeof w.change>,
      index: w.index,
    };
  };

  // --- Links

  const linkView = (table: NameView, id: string): LinkObjectView => {
    const entry = table.get(id);
    const target = table.resolveAlias(entry?.target as string);
    const note = table.noteFor(id);
    return {
      id,
      path: table.path(id) as string,
      target,
      targetPath: table.path(target),
      broken: note === undefined,
    };
  };

  const linkChange = async (
    status: LinkResult['status'],
    records: NameRecord[],
    linkId: string,
    target: NoteId,
    message: string | null | undefined,
    path: string,
  ): Promise<LinkResult> => {
    const before = (await ctx.names()).table;
    const shown = status === 'unlinked' ? linkView(before, linkId) : null;
    const names = await ctx.appendNames(records, path);
    await ctx.pass({ renamed: [linkId], only: true });
    const change = await ctx.recordChange([target], message, null, true);
    return {
      status,
      link: shown ?? linkView(names.table, linkId),
      namesRevision: names.head,
      change,
    };
  };

  /** `Engine.readNote` without the queue: guide reads its instructions through it. */
  const readImpl = async (ref: string, opts: ReadNoteOptions): Promise<NoteView> => {
    let { table } = await ctx.names();
    const found = resolveNote(table, ref);
    if (found.notePath === null) {
      throw new EngineError(
        'not-found',
        'that note has no text (a dangling link or a deleted note)',
        ref,
      );
    }
    const role = ctx.roleOf(found.notePath);
    const stored = await ctx.loadStored(found.id);
    if (stored === undefined) {
      if (await ctx.isAbsent(found.id)) throw ctx.absentError(found.notePath, 'read');
      throw new EngineError('not-found', `no text for ${found.path}`, found.path);
    }
    const hash = await contentHash(stored);
    let note = await stores.notes.getNote(found.id);
    if (!note || note.contentHash !== hash || note.role !== role || note.path !== found.notePath) {
      await ctx.pass({ ids: [found.id], only: true });
      note = await stores.notes.getNote(found.id);
    }
    if (!note) throw new EngineError('not-found', `no note at ${found.path}`, found.path);
    let recorded = false;
    if ((opts.record ?? true) && markdown.recordsReads(note.role)) {
      const time = now();
      const event: LogInput = {
        id: newId(),
        kind: 'read',
        item: found.id,
        time,
        client: ctx.config.clientId,
      };
      await stores.events.append([event], { now: time });
      await foldWithNames(
        stores.events,
        stores.scores,
        stores.indexMeta,
        (await ctx.names()).table,
        foldOptions(ctx.config),
      );
      recorded = true;
    }
    const names = await ctx.names();
    table = names.table;
    const links: LinkView[] = (await stores.notes.linksFrom(found.id)).map((l) => {
      const target = table.resolveAlias(l.target);
      const path = table.path(target);
      return { id: target, path, name: linkSpelling(table, target), dangling: path === null };
    });
    links.sort(byPath);
    const backlinks = (await stores.notes.backlinks(found.id)).map((b) => noteName(table, b));
    backlinks.sort(byPath);
    return {
      id: found.id,
      path: found.path,
      notePath: found.notePath,
      text: render(stored, table),
      hash,
      namesRevision: names.head,
      mtime: note.mtime,
      title: note.title,
      role: note.role,
      date: note.date,
      published: note.role === 'blog' ? markdown.isPublished(stored) : null,
      sections: (await stores.terms.sectionsOf(found.id)).map((s) => ({
        index: s.index,
        heading: s.heading,
        startLine: s.startLine,
        endLine: s.endLine,
      })),
      links,
      backlinks,
      aliases: table
        .linksTo(found.id)
        .map((l) => table.path(l.id) as string)
        .sort(),
      recorded,
    };
  };

  const sync = createSyncMethods(ctx);

  const engine: Engine = {
    get config() {
      return ctx.config;
    },

    applyRemote: (input) => serial(() => sync.applyRemote(input ?? {})),
    syncStatus: () => serial(() => sync.syncStatus()),
    prepareSync: (opts) => serial(() => sync.prepareSync(opts)),
    applySync: (prepared, response) => serial(() => sync.applySync(prepared, response)),
    resetSync: () => serial(() => sync.resetSync()),
    conflictOriginals: (ids) => serial(() => sync.conflictOriginals(ids ?? [])),

    index: (opts = {}) =>
      serial(() =>
        ctx.pass({
          ...(opts.rebuild ? { rebuild: true } : {}),
          ...(opts.ids ? { ids: opts.ids } : {}),
          ...(opts.renamed ? { renamed: opts.renamed } : {}),
        }),
      ),

    search: (query, opts: SearchOptions = {}) =>
      serial(async () => {
        const mode = checkMode(opts.mode ?? 'hot');
        const limit = checkLimit(opts.limit);
        for (const d of [opts.since, opts.until]) {
          if (d !== undefined && !isDateString(d)) {
            throw new EngineError('invalid-argument', `not a calendar date like 2026-01-31: ${d}`);
          }
        }
        if (typeof query !== 'string' || query.trim() === '') return listImpl(mode, limit);
        const dated = opts.since !== undefined || opts.until !== undefined;
        let ranked = await rankSearch(stores, query, {
          ...rankingInput,
          mode,
          ...(dated ? { searchRoles: ['dated', 'blog'] as const } : { limit }),
        });
        if (dated) {
          const kept: RankedResult[] = [];
          for (const r of ranked) {
            if (kept.length >= limit) break;
            const date = (await stores.notes.getNote(r.item))?.date;
            if (!date) continue;
            if (opts.since !== undefined && date < opts.since) continue;
            if (opts.until !== undefined && date > opts.until) continue;
            kept.push(r);
          }
          ranked = kept;
        }
        return view(ranked, mode, query);
      }),

    list: (mode = 'hot', opts: ListOptions = {}) =>
      serial(() => listImpl(checkMode(mode), checkLimit(opts.limit))),

    readNote: (ref, opts: ReadNoteOptions = {}) => serial(() => readImpl(ref, opts)),

    saveNote: (ref, text, opts: SaveNoteOptions = {}) =>
      serial(async (): Promise<SaveResult> => {
        if (typeof text !== 'string') {
          throw new EngineError('invalid-argument', 'text must be a string');
        }
        return saveImpl(ref, { visible: text }, opts);
      }),

    saveStored: (id, stored, opts: SaveNoteOptions = {}) =>
      serial(async (): Promise<SaveResult> => {
        if (typeof stored !== 'string') {
          throw new EngineError('invalid-argument', 'text must be a string');
        }
        if (!isNoteId(id)) throw new EngineError('invalid-path', 'saveStored takes a note id', id);
        return saveImpl(id, { stored }, opts);
      }),

    move: (from, to, opts: MoveOptions = {}) =>
      serial(async (): Promise<MoveResult> => {
        const at = await ctx.viewAt(opts.asOf);
        const id = resolveObject(at, from);
        const { table } = await ctx.names();
        const current = table.get(id);
        if (!current || current.parent === null) {
          throw new EngineError('not-found', `nothing at ${from}`, from);
        }
        const object = current.object;
        if (object === 'link') refuseExcludedLink(table, current);
        const fromPath = table.path(id) as string;
        if (object !== 'folder') ctx.roleOf(fromPath);
        const toPath = object === 'folder' ? normalizeFolderPath(to) : normalizeNotePath(to);
        if (object !== 'folder') ctx.roleOf(toPath);
        else if (
          ctx.roleAt(`${toPath}/x.md`) === 'excluded' ||
          ctx.roleAt(`${fromPath}/x.md`) === 'excluded'
        ) {
          throw new EngineError('excluded', 'that path is excluded from somememos', null);
        }
        const name =
          object === 'folder'
            ? markdown.baseName(toPath)
            : markdown.stripMd(markdown.baseName(toPath));
        const folders = ensureFolders(table, markdown.dirName(toPath), ctx.newId);
        if (!folders.ok) throw nameError(folders.rejection, toPath);
        if (folders.folder === current.parent && name === current.name) {
          throw new EngineError('invalid-argument', 'that is where it is already', toPath);
        }
        const record =
          folders.folder === current.parent && folders.records.length === 0
            ? renameRecord(current, name)
            : moveRecord(current, folders.folder, name);
        ctx.lastRespell = null;
        const names = await ctx.appendNames([...folders.records, record], toPath);
        const after = names.table;
        const newPath = after.path(id) as string;

        // Role patterns that name the folder follow it (PLAN.md section 4).
        const rolePatterns: { from: string; to: string }[] = [];
        if (object === 'folder') {
          const roles: Record<string, string[]> = {};
          let changedRoles = false;
          for (const [role, patterns] of Object.entries(ctx.config.roles)) {
            roles[role] = (patterns ?? []).map((p) => {
              const q = rewritePattern(p, fromPath, newPath);
              if (q !== p) {
                rolePatterns.push({ from: p, to: q });
                changedRoles = true;
              }
              return q;
            });
          }
          if (changedRoles) {
            await ctx.setConfig({ ...ctx.config, roles });
            rankingInput = rankingParamsFromConfig(ctx.config);
          }
        }
        const respelled = ctx.working ? ((await ctx.syncWorking()) ?? ctx.lastRespell) : null;
        const moved: NoteId[] = [];
        if (object === 'note') moved.push(id);
        else if (object === 'link') moved.push(after.resolveAlias(current.target as string));
        else {
          for (const n of after.notes()) {
            const p = after.path(n.id);
            if (p !== null && p.startsWith(`${newPath}/`)) moved.push(n.id);
          }
        }
        return stores.indexTransaction(async () => {
          const index = await ctx.pass({ renamed: [id], only: true });
          const change = await ctx.recordChange(moved, opts.message, null, true);
          return {
            status: 'moved' as const,
            id,
            object,
            from: fromPath,
            to: newPath,
            namesRevision: names.head,
            rolePatterns,
            change,
            respelled: ctx.working
              ? (respelled ?? {
                  from: names.head,
                  to: names.head,
                  rewritten: [],
                  moved: [],
                  kept: [],
                  blocked: [],
                })
              : null,
            index,
          };
        });
      }),

    deleteNote: (ref, opts: ChangeOptions = {}) =>
      serial(async (): Promise<DeleteResult> => {
        const { table } = await ctx.names();
        const found = resolveNote(table, ref);
        if (found.viaLink) {
          throw new EngineError(
            'invalid-argument',
            `${found.path} is a link (another name for a note); delete the link instead`,
            found.path,
          );
        }
        if (found.notePath === null) throw new EngineError('not-found', `no note at ${ref}`, ref);
        ctx.roleOf(found.notePath);
        // Its only text is on another device, which would lose it unseen.
        if (await ctx.isAbsent(found.id)) throw ctx.absentError(found.notePath, 'delete');
        const current = table.get(found.id);
        // Which text this delete removed, for a sync that sends it by name only.
        // The version last indexed (in a working folder, the one committed).
        const removed =
          (await stores.notes.getNote(found.id))?.contentHash ?? (await ctx.storedHash(found.id));
        if (removed !== null) await updateRemoved(stores.meta, { [found.id]: removed });
        await ctx.removeText(found.id);
        await ctx.appendNames(
          [deleteRecord(current as NonNullable<typeof current>)],
          found.notePath,
        );
        return stores.indexTransaction(async () => {
          const index = await ctx.pass({ ids: [found.id], only: true });
          const change = await ctx.recordChange([found.id], opts.message);
          return {
            status: 'deleted' as const,
            id: found.id,
            path: found.notePath as string,
            change,
            index,
          };
        });
      }),

    deleteFolder: (ref, _opts: ChangeOptions = {}) =>
      serial(async () => {
        const { table } = await ctx.names();
        const id = resolveObject(table, ref);
        const entry = table.get(id);
        if (!entry || entry.object !== 'folder') {
          throw new EngineError('not-found', `no folder at ${ref}`, ref);
        }
        if (ctx.isExcludedObject(table, id)) {
          throw new EngineError('excluded', 'that path is excluded from somememos', null);
        }
        const path = table.path(id) as string;
        if (table.children(id).length > 0) {
          throw new EngineError('not-empty', `the folder ${path} is not empty`, path);
        }
        await ctx.appendNames([deleteRecord(entry)], path);
        return { id, path };
      }),

    createFolder: (parentRef, name, _opts: ChangeOptions = {}) =>
      serial(async () => {
        const { table } = await ctx.names();
        let parent: string = ROOT_FOLDER_ID;
        if (typeof parentRef === 'string' && parentRef !== '' && parentRef !== ROOT_FOLDER_ID) {
          const id = isObjectId(parentRef)
            ? resolveObject(table, parentRef)
            : (() => {
                const path = normalizeFolderPath(parentRef.replace(/\/+$/, ''));
                if (ctx.roleAt(`${path}/x.md`) === 'excluded') {
                  throw new EngineError('excluded', 'that path is excluded from somememos', null);
                }
                const found = table.lookup(path);
                if (found === undefined) {
                  throw new EngineError('not-found', `no folder ${path}`, path);
                }
                return found;
              })();
          const entry = table.get(id);
          if (!entry || entry.object !== 'folder' || table.path(id) === null) {
            throw new EngineError('not-found', `no folder ${parentRef}`, null);
          }
          parent = id;
        } else if (typeof parentRef !== 'string') {
          throw new EngineError('invalid-argument', 'a folder is named by its id or its path');
        }
        if (ctx.isExcludedObject(table, parent)) {
          throw new EngineError('excluded', 'that path is excluded from somememos', null);
        }
        if (typeof name !== 'string' || !isSlug(name) || newNameProblem(name) !== null) {
          throw new EngineError(
            'invalid-path',
            'a new folder name is lower-case words joined by hyphens',
            null,
          );
        }
        const parentPath = table.path(parent) as string;
        const path = parentPath === '' ? name : `${parentPath}/${name}`;
        if (ctx.roleAt(`${path}/x.md`) === 'excluded') {
          throw new EngineError('excluded', 'that path is excluded from somememos', null);
        }
        const id = ctx.newId('folder');
        const names = await ctx.appendNames([createFolderRecord(id, parent, name)], path);
        return { id, path, namesRevision: names.head };
      }),

    folders: () =>
      serial(async () => {
        const { table } = await ctx.names();
        const out: FolderView[] = table.folders().map((f) => {
          const children = table.children(f.id);
          return {
            id: f.id,
            path: table.path(f.id) as string,
            notes: children.filter((c) => c.object === 'note').length,
            folders: children.filter((c) => c.object === 'folder').length,
          };
        });
        return out.sort(byPath);
      }),

    tree: (opts: TreeOptions = {}) =>
      serial(async (): Promise<TreeView> => {
        const depth = treeDepth(opts.depth);
        const { table, head } = await ctx.names();
        const ref = opts.folder;
        let start = ROOT_FOLDER_ID;
        if (ref !== undefined && ref !== '' && ref !== ROOT_FOLDER_ID) {
          let id: string | undefined;
          if (typeof ref === 'string' && isObjectId(ref)) {
            id = table.resolveAlias(ref);
          } else {
            const path = normalizeFolderPath(ref.replace(/\/+$/, ''));
            if (ctx.roleAt(`${path}/x.md`) === 'excluded') {
              throw new EngineError('excluded', 'that path is excluded from somememos', null);
            }
            id = table.lookup(path);
          }
          const entry = id === undefined ? undefined : table.get(id);
          if (!entry || entry.object !== 'folder' || table.path(entry.id) === null) {
            throw new EngineError('not-found', `no folder ${ref}`, null);
          }
          if (ctx.isExcludedObject(table, entry.id)) {
            throw new EngineError('excluded', 'that path is excluded from somememos', null);
          }
          start = entry.id;
        }
        const notes = new Map((await stores.notes.listNotes()).map((n) => [n.id, n]));
        const absent = new Set((await ctx.findAbsent()).keys());
        const root = buildTree(
          {
            view: table,
            notes,
            config: ctx.config.roles,
            isExcluded: (id) => ctx.isExcludedObject(table, id),
            absent,
          },
          start,
          depth,
        );
        return { namesRevision: head, root };
      }),

    guidance: () =>
      serial(async () => {
        const { table } = await ctx.names();
        return guidanceStatus(table, ctx.config.roles, (id) => ctx.isExcludedObject(table, id));
      }),

    guide: (opts: GuideOptions = {}) =>
      serial(async (): Promise<GuideView> => {
        const record = opts.record ?? true;
        const before = (await ctx.names()).table;
        const id = instructionsNote(
          before,
          (path) => ctx.roleAt(path),
          (obj) => ctx.isExcludedObject(before, obj),
        );
        let instructions: GuideInstructions | null = null;
        if (id !== undefined) {
          try {
            const note = await readImpl(id, { record });
            instructions = {
              id: note.id,
              path: note.notePath,
              title: note.title,
              text: note.text,
              absent: false,
              hash: note.hash,
              recorded: note.recorded,
            };
          } catch (error) {
            if (!(error instanceof EngineError) || error.code !== 'text-absent') throw error;
            const name = before.get(id)?.name ?? '';
            instructions = {
              id,
              path: before.path(id) as string,
              title: (await stores.notes.getNote(id))?.title ?? name,
              text: null,
              absent: true,
              hash: null,
              recorded: false,
            };
          }
        }

        // The lists: the outline of each place, and one line of each note.
        const { table, head } = await ctx.names();
        const isExcluded = (obj: string) => ctx.isExcludedObject(table, obj);
        const status = guidanceStatus(table, ctx.config.roles, isExcluded);
        const notes = new Map((await stores.notes.listNotes()).map((n) => [n.id, n]));
        const absent = new Set((await ctx.findAbsent()).keys());
        const outline = (path: string) => {
          const place = status.places.find((p) => p.path === path && p.object === 'folder');
          if (place?.state !== 'present' || place.id === null) return null;
          const input = { view: table, notes, config: ctx.config.roles, isExcluded, absent };
          return buildTree(input, place.id, Infinity);
        };
        const entry = async (n: TreeNote): Promise<GuideEntry> => {
          if (n.absent)
            return { id: n.id, path: n.path, title: n.title, description: null, absent: true };
          // Derived on read, never stored; reading text for a list logs nothing.
          const stored = await ctx.loadStored(n.id, false);
          const description =
            stored === undefined ? null : markdown.noteDescription(render(stored, table));
          return { id: n.id, path: n.path, title: n.title, description };
        };
        const [prefPlace, skillPlace] = GUIDANCE_PLACES.filter((p) => p.object === 'folder');
        const prefTree = prefPlace ? outline(prefPlace.path) : null;
        const skillTree = skillPlace ? outline(skillPlace.path) : null;
        const preferences: GuideEntry[] = [];
        for (const n of prefTree ? guideNotesIn(prefTree) : []) preferences.push(await entry(n));
        const found = skillTree ? skillsIn(skillTree) : { skills: [], loose: [] };
        const skills = [];
        for (const s of found.skills) {
          skills.push({ ...(await entry(s.note)), name: s.name, folder: s.folder, files: s.files });
        }
        return {
          namesRevision: head,
          instructions,
          preferences,
          skills,
          looseSkillFiles: found.loose,
          status,
        };
      }),

    createGuidance: (opts: ChangeOptions = {}) =>
      serial(async (): Promise<GuidanceResult> => {
        const status = async () => {
          const { table } = await ctx.names();
          return guidanceStatus(table, ctx.config.roles, (id) => ctx.isExcludedObject(table, id));
        };
        const before = await status();
        let addedMemoPattern: string | null = null;
        if (before.missingPatterns.length > 0) {
          // A config change like any other: re-index under the new roles, logging nothing.
          const next = withGuidePatterns(ctx.config.roles, before.missingPatterns);
          addedMemoPattern = next.memoPattern;
          const to = { ...ctx.config, roles: next.roles };
          await applyConfigChange({ stores, text: ctx.text, from: ctx.config, to, now });
          await ctx.setConfig(to);
          rankingInput = rankingParamsFromConfig(ctx.config);
        }
        const created: string[] = [];
        let change: ChangeRecord | null = null;
        for (const place of (await status()).places) {
          if (place.state !== 'missing') continue;
          if (place.object === 'folder') {
            const { table } = await ctx.names();
            const folders = ensureFolders(table, place.path, ctx.newId);
            if (!folders.ok) throw nameError(folders.rejection, place.path);
            await ctx.appendNames(folders.records, place.path);
          } else {
            const saved = await saveImpl(
              place.path,
              { visible: AGENTS_STARTER_TEXT },
              {
                baseHash: null,
                message: opts.message ?? null,
              },
            );
            if (saved.status === 'saved') change = saved.change;
          }
          created.push(place.path);
        }
        const { head } = await ctx.names();
        return {
          status: await status(),
          addedPatterns: before.missingPatterns,
          addedMemoPattern,
          created,
          change,
          namesRevision: head,
        };
      }),

    createLink: (noteRef, path, opts: ChangeOptions = {}) =>
      serial(async () => {
        const { table } = await ctx.names();
        const note = resolveNote(table, noteRef);
        if (note.notePath === null)
          throw new EngineError('not-found', 'that note has no folder', noteRef);
        // No second name for an excluded note (named by id, its path was not checked).
        ctx.roleOf(note.notePath);
        const linkPath = normalizeNotePath(path);
        ctx.roleOf(linkPath);
        const folders = ensureFolders(table, markdown.dirName(linkPath), ctx.newId);
        if (!folders.ok) throw nameError(folders.rejection, linkPath);
        const id = ctx.newId('link');
        const record = createLinkRecord(
          id,
          folders.folder,
          markdown.stripMd(markdown.baseName(linkPath)),
          note.id,
        );
        return linkChange(
          'linked',
          [...folders.records, record],
          id,
          note.id,
          opts.message,
          linkPath,
        );
      }),

    retargetLink: (linkRef, noteRef, opts: ChangeOptions = {}) =>
      serial(async () => {
        const { table } = await ctx.names();
        const id = resolveObject(table, linkRef);
        const entry = table.get(id);
        if (!entry || entry.object !== 'link')
          throw new EngineError('not-found', `no link at ${linkRef}`, linkRef);
        refuseExcludedLink(table, entry);
        const note = resolveNote(table, noteRef);
        if (note.notePath !== null) ctx.roleOf(note.notePath);
        else if (ctx.isExcludedObject(table, note.id)) {
          throw new EngineError('excluded', 'that path is excluded from somememos', null);
        }
        return linkChange(
          'retargeted',
          [retargetRecord(entry, note.id)],
          id,
          note.id,
          opts.message,
          table.path(id) as string,
        );
      }),

    deleteLink: (linkRef, opts: ChangeOptions = {}) =>
      serial(async () => {
        const { table } = await ctx.names();
        const id = resolveObject(table, linkRef);
        const entry = table.get(id);
        if (!entry || entry.object !== 'link')
          throw new EngineError('not-found', `no link at ${linkRef}`, linkRef);
        refuseExcludedLink(table, entry);
        return linkChange(
          'unlinked',
          [deleteRecord(entry)],
          id,
          table.resolveAlias(entry.target as string),
          opts.message,
          table.path(id) as string,
        );
      }),

    links: () =>
      serial(async () => {
        const { table } = await ctx.names();
        return table
          .links()
          .map((l) => linkView(table, l.id))
          .sort(byPath);
      }),

    brokenLinks: () =>
      serial(async () => {
        const { table } = await ctx.names();
        return table
          .links()
          .map((l) => linkView(table, l.id))
          .filter((l) => l.broken)
          .sort(byPath);
      }),

    names: (opts = {}) =>
      serial(async () => {
        const { table, head } = await ctx.names();
        const entries =
          opts.sinceMutation !== undefined
            ? await stores.events.names({ afterMutation: opts.sinceMutation })
            : await stores.events.names();
        const shown: NameEntryView[] = [];
        for (const e of entries) {
          if (ctx.isExcludedObject(table, e.record.id)) continue;
          shown.push({
            id: e.id,
            record: e.record,
            time: e.time,
            client: e.client,
            state: e.state,
            mutation: e.mutation,
          });
        }
        return { revision: head, entries: shown };
      }),

    render: (stored, opts = {}) =>
      serial(async () => {
        if (typeof stored !== 'string')
          throw new EngineError('invalid-argument', 'text must be a string');
        return render(stored, await ctx.viewAt(opts.asOf));
      }),

    commit: (opts: CommitOptions = {}) =>
      serial(() =>
        stores.indexTransaction(async (): Promise<CommitResult> => {
          const filters = (opts.paths ?? []).map((p) => markdown.normalizePath(p) ?? p);
          const index = await ctx.pass({ force: filters });
          const { table } = await ctx.names();
          const pending = await readUncommitted(stores.meta);
          const selected =
            filters.length === 0
              ? pending
              : pending.filter((id) => {
                  const path = table.path(id);
                  return path !== null && filters.some((f) => pathCovers(f, path));
                });
          const chosen = new Set(selected);
          const remaining = pending
            .filter((p) => !chosen.has(p))
            .map((id) => noteName(table, id))
            .sort(byPath);
          const created = index.adopted.map((a) => noteName(table, a.id)).sort(byPath);
          // Files over notes whose text never reached this device: never committed.
          const refused: NoteName[] = [];
          for (const id of await ctx.absentRecorded()) {
            const path = table.path(id);
            if (path === null || (await ctx.strayFile(id)) === undefined) continue;
            if (filters.length > 0 && !filters.some((f) => pathCovers(f, path))) continue;
            refused.push(noteName(table, id));
          }
          refused.sort(byPath);
          if (selected.length === 0) {
            const only = refused[0];
            if (only && filters.length > 0 && created.length === 0) {
              throw ctx.absentError(only.path as string, 'save');
            }
            return { committed: false, change: null, remaining, created, refused, index };
          }
          const change = await ctx.recordChange(selected, opts.message);
          return { committed: true, change, remaining, created, refused, index };
        }),
      ),

    log: (opts: LogOptions = {}) =>
      serial(async () => {
        if (opts.query !== undefined && typeof opts.query !== 'string') {
          throw new EngineError('invalid-argument', 'query must be a string');
        }
        const { table } = await ctx.names();
        let note: NoteId | undefined;
        if (opts.note !== undefined) {
          if (isNoteId(opts.note)) note = table.resolveAlias(opts.note);
          else note = resolveNote(table, opts.note).id;
        }
        const query = opts.query?.trim() ? parseQuery(opts.query, stores.terms.analyzer) : null;
        const changes = await stores.events.changes({
          ...(note !== undefined ? { note } : {}),
          ...(opts.op !== undefined ? { op: opts.op } : {}),
          ...(opts.since !== undefined ? { since: opts.since } : {}),
          ...(opts.until !== undefined ? { until: opts.until } : {}),
          ...(opts.all && opts.limit !== undefined && !query ? { limit: opts.limit } : {}),
        });
        const matching = query
          ? changes.filter(
              (c) =>
                c.message !== null && matchesAllClauses(c.message, query, stores.terms.analyzer),
            )
          : changes;
        // Excluded notes are never shown: they leave the record, and a record
        // that named only excluded notes is left out.
        const views: ChangeView[] = [];
        for (const c of matching) {
          const notes = c.notes.filter((id) => !ctx.isExcludedObject(table, id));
          if (c.notes.length > 0 && notes.length === 0) continue;
          views.push({ ...c, notes, paths: notes.map((id) => table.path(id)) });
        }
        const shown = opts.all
          ? views
          : views.filter(
              (c) =>
                c.paths.length === 0 ||
                c.paths.some((p) => p === null || ctx.roleAt(p) !== 'dated'),
            );
        return opts.limit === undefined ? shown : shown.slice(0, Math.max(0, opts.limit));
      }),

    status: () =>
      serial(async (): Promise<EngineStatus> => {
        const { table, head } = await ctx.names();
        const notes = await stores.notes.listNotes();
        const byRole = { memo: 0, dated: 0, source: 0, blog: 0, guide: 0 };
        for (const n of notes) byRole[n.role]++;
        const uncommitted = (await readUncommitted(stores.meta))
          .map((id) => noteName(table, id))
          .sort(byPath);
        let unknown: string[] = [];
        let missing: { id: NoteId; path: string }[] = [];
        let absentFound: Map<NoteId, string>;
        if (ctx.working) {
          const scan = await ctx.working.scan();
          unknown = scan.unknown.filter((p) => {
            const role = ctx.roleAt(p);
            return role !== null && role !== 'excluded';
          });
          absentFound = await ctx.findAbsent(scan.missing);
          missing = scan.missing.filter(
            (m) => ctx.roleAt(m.path) !== 'excluded' && !absentFound.has(m.id),
          );
        } else {
          absentFound = await ctx.findAbsent();
        }
        const absent: NoteAbsence[] = [];
        for (const [id, path] of absentFound) {
          absent.push({ id, path, file: (await ctx.strayFile(id)) !== undefined });
        }
        absent.sort(byPath);
        const pending = (await stores.events.names()).filter((e) => e.state === 'pending').length;
        const events = await stores.events.countByKind();
        const activity = { read: events.read, edit: events.edit, mention: events.mention };
        return {
          clientId: ctx.config.clientId,
          notes: { total: notes.length, ...byRole },
          sections: (await stores.terms.statistics()).sectionCount,
          dangling: (await stores.notes.danglingTargets()).length,
          events,
          activity: { ...activity, total: activity.read + activity.edit + activity.mention },
          changes: (await stores.events.changes()).length,
          uncommitted,
          unknown,
          missing,
          absent,
          names: {
            revision: head,
            working: ctx.working ? await ctx.working.revision() : null,
            pending,
            records: events.name,
          },
          fold: {
            cursor: (await stores.scores.foldState()).cursor,
            lastSeq: await stores.events.lastSeq(),
          },
          firstIndexedAt: await firstIndexedAt(stores.meta),
          config: {
            weights: ctx.config.weights,
            alpha: ctx.config.alpha,
            halfLives: ctx.config.halfLives,
            burstWindow: ctx.config.burstWindow,
            roles: ctx.config.roles,
            analyzer: ctx.config.analyzer,
            changeOps: ctx.config.changeOps,
          },
        };
      }),

    noteTitles: () =>
      serial(async () => {
        const out: NoteTitle[] = [];
        for (const n of await stores.notes.listNotes()) {
          out.push({
            id: n.id,
            path: n.path,
            title: n.title,
            role: n.role,
            date: n.date,
            published: await publishedOf(n),
          });
        }
        return out;
      }),

    danglingLinks: () =>
      serial(async (): Promise<DanglingView[]> => {
        const { table } = await ctx.names();
        return (await stores.notes.danglingTargets()).map((d) => ({
          id: d.id,
          name: table.get(d.id)?.name ?? d.id,
          count: d.count,
        }));
      }),

    diaryPath: (date) =>
      serial(async (): Promise<DiaryPath> => {
        const { path, date: day } = diaryPathImpl(date);
        const { table } = await ctx.names();
        return { path, date: day, id: table.lookupNote(path) ?? null };
      }),

    ensureDiary: (date, options = {}) =>
      serial(async (): Promise<DiaryEntry> => {
        const { path, date: day } = diaryPathImpl(date);
        // Any change already made is logged as usual first.
        await ctx.pass();
        const { table } = await ctx.names();
        const existing = table.lookupNote(path);
        if (existing !== undefined && (await ctx.text.stat(existing))) {
          return { path, date: day, id: existing, created: false };
        }
        const stub = `# ${day}\n`;
        const c =
          existing !== undefined ? { id: existing, records: [] } : ctx.createRecords(table, path);
        // The generated heading is not the person's edit: it logs nothing and
        // is not uncommitted (so no reminder names it), unless the host asks.
        await writeNote({
          id: c.id,
          records: c.records,
          stored: stub,
          path,
          created: true,
          message: null,
          quiet: options?.uncommitted !== true,
          noChange: true,
        });
        return { path, date: day, id: c.id, created: true };
      }),

    exportLog: () =>
      serial(async () => {
        const { table, head } = await ctx.names();
        const lines: ExportRecord[] = [
          { type: 'format', version: EXPORT_FORMAT_VERSION, namesRevision: head },
        ];
        for (const e of await stores.events.names()) {
          if (ctx.isExcludedObject(table, e.record.id)) continue;
          lines.push({
            type: 'name',
            id: e.id,
            record: e.record,
            time: e.time,
            client: e.client,
            mutation: e.state === 'accepted' ? e.mutation : null,
          });
        }
        const timed: { time: number; order: number; record: ExportRecord }[] = [];
        let order = 0;
        for (const e of await stores.events.readAfter(0)) {
          if (e.kind === 'name') continue;
          if (ctx.isExcludedObject(table, e.item)) continue;
          timed.push({
            time: e.time,
            order: order++,
            record: {
              type: 'log',
              id: e.id,
              kind: e.kind,
              item: e.item,
              time: e.time,
              client: e.client,
            },
          });
        }
        for (const c of (await stores.events.changes()).reverse()) {
          if (c.notes.some((id) => ctx.isExcludedObject(table, id))) continue;
          timed.push({
            time: c.time,
            order: order++,
            record: {
              type: 'change',
              id: c.id,
              time: c.time,
              client: c.client,
              message: c.message,
              op: c.op,
              notes: [...c.notes],
              conflictOf: c.conflictOf,
            },
          });
        }
        timed.sort((a, b) => a.time - b.time || a.order - b.order);
        return [...lines, ...timed.map((t) => t.record)]
          .map((r) => `${JSON.stringify(r)}\n`)
          .join('');
      }),

    importLog: (entries) =>
      serial(async (): Promise<ImportResult> => {
        const records = typeof entries === 'string' ? parseExport(entries) : entries;
        let events: EventInput[] = [];
        let names: NameInput[] = [];
        let changes: ChangeInput[] = [];
        let converted: ConvertV1Report | null = null;
        if (isVersion1(records)) {
          const result = await convertImport(records);
          events = result.events;
          names = result.names;
          changes = result.changes;
          converted = result.report;
        } else {
          for (const r of records) {
            if (r.type === 'format') {
              if (r.version !== EXPORT_FORMAT_VERSION) {
                throw new EngineError(
                  'invalid-argument',
                  `unknown export format ${String(r.version)}`,
                );
              }
            } else if (r.type === 'name') {
              names.push({
                id: r.id,
                kind: 'name',
                record: r.record,
                time: r.time,
                client: r.client,
                mutation: r.mutation ?? null,
              });
            } else if (r.type === 'log') {
              events.push({ id: r.id, kind: r.kind, item: r.item, time: r.time, client: r.client });
            } else if (r.type === 'change') {
              changes.push({
                id: r.id,
                time: r.time,
                client: r.client,
                message: r.message ?? null,
                op: r.op ?? null,
                notes: r.notes ?? [],
                conflictOf: r.conflictOf ?? null,
              });
            } else {
              throw new EngineError(
                'invalid-argument',
                `unknown record type: ${String((r as { type?: unknown }).type)}`,
              );
            }
          }
        }
        let appendedNames;
        let appendedLog;
        let appendedChanges;
        try {
          appendedNames = await stores.events.append(names);
          appendedLog = await stores.events.append(events);
          appendedChanges = await stores.events.appendChanges(changes);
        } catch (error) {
          throw new EngineError(
            'invalid-argument',
            `the export holds an invalid entry: ${(error as Error).message}`,
          );
        }
        await ctx.refreshNames();
        await ctx.syncWorking();
        await ctx.pass();
        const f = await foldWithNames(
          stores.events,
          stores.scores,
          stores.indexMeta,
          (await ctx.names()).table,
          foldOptions(ctx.config),
        );
        return {
          log: appendedLog,
          names: appendedNames,
          changes: appendedChanges,
          folded: { events: f.events },
          converted,
        };
      }),
  };

  /**
   * A version 1 export converted for this brain (`storage.convertV1`): into
   * an empty brain as it is; into one with notes, each version 1 item that
   * ends at a path this brain has is mapped onto that note's id.
   */
  async function convertImport(records: readonly ExportRecord[]) {
    const log: V1LogEntry[] = [];
    const v1changes: V1Change[] = [];
    for (const raw of records) {
      const r = raw as unknown as Record<string, unknown>;
      if (r.type === 'log') {
        log.push({
          id: String(r.id),
          kind: r.kind as V1LogEntry['kind'],
          item: String(r.item),
          ...(typeof r.to === 'string' ? { to: r.to } : {}),
          time: Number(r.time),
          client: String(r.client),
        });
      } else if (r.type === 'change') {
        v1changes.push({
          id: String(r.id),
          time: Number(r.time),
          client: String(r.client),
          message: (r.message as string | null) ?? null,
          op: (r.op as string | null) ?? null,
          paths: Array.isArray(r.paths) ? (r.paths as string[]) : [],
        });
      } else {
        throw new EngineError(
          'invalid-argument',
          `unknown record type in a version 1 export: ${String(r.type)}`,
        );
      }
    }
    const { table } = await ctx.names();
    const existing = new Map<string, NoteId>();
    for (const n of table.notes()) {
      const p = table.path(n.id);
      if (p !== null && ctx.roleAt(p) !== 'excluded') existing.set(p, n.id);
    }
    const paths = [...existing.keys()];
    if (ctx.working) {
      for (const p of (await ctx.working.scan()).unknown) {
        const role = ctx.roleAt(p);
        if (role !== null && role !== 'excluded') paths.push(p);
      }
    }
    let result;
    try {
      result = convertV1({ log, changes: v1changes, paths, now: now() });
    } catch (error) {
      throw new EngineError(
        'invalid-argument',
        `the version 1 export cannot be converted: ${(error as Error).message}`,
      );
    }
    const remap = new Map<NoteId, NoteId>();
    for (const [path, id] of existing) {
      const v1 = result.ids[path];
      if (v1 !== undefined && v1 !== id) remap.set(v1, id);
    }
    const map = (id: NoteId) => remap.get(id) ?? id;
    return {
      events: result.events.map((e) => ({ ...e, item: map(e.item) })),
      names: result.names.filter((n) => !remap.has(n.record.id)),
      changes: result.changes.map((c) => ({
        ...c,
        notes: c.notes.map(map),
        conflictOf: c.conflictOf ? map(c.conflictOf) : null,
      })),
      report: result.report,
    };
  }

  return engine;
}
