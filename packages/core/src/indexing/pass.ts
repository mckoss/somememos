// The incremental index pass (IMPLEMENTATION.md tasks 1.7 to 1.10, 2.0 and
// I.2; PLAN.md section 4, "Identity"): bring the derived stores up to date
// with a `NoteTextStore` (stored form, by note id) and the name table, and log
// the `edit` and `mention` events text changes imply. Isomorphic: the CLI
// runs it over a working folder, the web app over a table in the browser, the
// server over its git repository.
//
// Notes are keyed by id; a path is the note's current name in the table. The
// pass never infers a rename (it has nothing to infer: the text store has no
// paths) and never resolves a link: links are ids in the stored form, put
// there when the text was saved (`names.readBack`). The keyword index and
// titles are built from the **visible** text, the stored form rendered at the
// current names (`names.render`).
//
// Change detection is cheap first: a note whose fingerprint
// (`storage.contentFingerprint`) equals the last pass's, and whose path, role
// and date are unchanged, is not read. Otherwise its stored form is hashed
// (unless the store knows the hash), and only a different hash counts as a
// change. Ids given in `ids` are always compared.
//
// Names. The index records the names revision it was rendered at. When the
// names have moved on, the pass compares the two tables: a note whose path
// changed is re-read (its role, date and title may change), and every note
// that links to an object whose spelling changed (`names.linkSpelling`:
// renamed, moved, created, deleted, or now sharing a bare name with another
// object; PLAN.md section 4, "Names change includes creates and deletes") is
// rendered again, so its sections and the `dangling` flags of its links stay
// current. None of that logs anything.
//
// Events, only after the baseline (the first pass over an empty index logs
// nothing, since nothing is known to have changed):
// - `edit`, for a scored note (a memo or a blog post; `markdown.isScoredRole`)
//   whose stored form changed, or a new one, at the text's mtime (at most now).
// - `mention`, for each note id that a changed or new scored or dated note's
//   new version links and its old version did not, at the same time as the
//   note's edit: placed targets only when they are scored, unplaced targets
//   (dangling links, deleted notes) always. A note linking to itself
//   mentions nothing.
// - Source notes log nothing; a changed one is reported as a warning.
// - A note whose text is gone leaves the index (its scores stay with its id:
//   history is history), unless the caller keeps it (`keep`: a working
//   folder's missing file, which is reported and changes nothing).
//
// Concurrency. Every pass that writes holds the index database's write lock
// (`indexTransaction`) from before it re-lists the text and the stored notes
// until it commits. Every id the pass logs is derived from what it describes
// (kind, note id, old and new hash, time), so logging the same change twice
// stores it once.
//
// Changes from elsewhere. Sync records the notes it is about to write
// (`indexer.pendingRemote`, ./state.ts) before writing them. A pass treats a
// note whose hash equals its pending hash as such a change and logs nothing
// for it, even when a crash came between the write and sync's own no-logging
// pass.

import * as markdown from '../markdown/index.js';
import { normalizeDanglingKey } from '../markdown/resolve.js';
import type { NameView } from '../names/table.js';
import { linkSpelling, linkedIds, render } from '../names/text.js';
import { affectedNotes } from '../names/table.js';
import { foldOptions, type BrainConfig } from '../storage/config.js';
import {
  contentFingerprint,
  contentHash,
  sha256Hex,
  type NoteTextStore,
  type TextEntry,
} from '../storage/content.js';
import { foldWithNames } from '../storage/fold.js';
import type { LogInput, NoteId, NoteLink, NoteRecord, NoteRole, Stores } from '../storage/types.js';
import { unixNow } from '../storage/validate.js';
import {
  META_BASELINE,
  META_FIRST_INDEXED,
  clearPendingRemote,
  readFingerprints,
  readIndexNamesRevision,
  readPendingRemote,
  readUncommitted,
  type PendingRemote,
  writeFingerprints,
  writeIndexNamesRevision,
  writeUncommitted,
} from './state.js';

export interface IndexPassOptions {
  readonly stores: Stores;
  /** Where the notes' stored form lives. */
  readonly text: NoteTextStore;
  readonly config: BrainConfig;
  /** The current names (the effective table at its head). */
  readonly names: NameView;
  /** The revision of `names`; recorded with the index. */
  readonly namesRevision: number;
  /**
   * The names at an earlier revision (the one the index was rendered at), to
   * find the notes that render differently now. Without it, a names change
   * re-renders every note.
   */
  readonly namesAt?: (revision: number) => Promise<NameView>;
  /** Reads a note's stored form. Default `text.read`. */
  readonly load?: (id: NoteId) => Promise<string | undefined>;
  /** Notes whose text is missing but which stay indexed as they are (a working folder's missing files). */
  readonly keep?: readonly NoteId[];
  /** `markdown.createRoleClassifier(config.roles)`. Default: built from `config`. */
  readonly classifier?: markdown.RoleClassifier;
  /** The clock, whole Unix seconds. Default: the system clock. */
  readonly now?: () => number;
  /**
   * Delete all derived data and rebuild it from the text, the names and the
   * event log. Events are still logged for notes that changed since the last pass.
   */
  readonly rebuild?: boolean;
  /**
   * Notes the caller knows changed: each is re-read and compared even when
   * its fingerprint looks unchanged, and the pass never takes the read-only
   * shortcut.
   */
  readonly ids?: readonly NoteId[];
  /** Objects whose names the caller changed; with the names revision, every note that renders differently is found anyway. */
  readonly renamed?: readonly string[];
  /**
   * Look only at the notes in `ids` and `renamed`, the notes the names
   * change since the last pass moved, and the notes that render differently
   * because of it; never list the rest. For a caller that knows nothing else
   * changed: the engine, after its own write to a text store. Ignored (a full
   * pass runs) on a rebuild, a baseline, with writes from elsewhere pending,
   * or when the earlier names are not an ancestor of `names`. Its summary's
   * `scanned` counts only the notes it looked at.
   */
  readonly only?: boolean;
  /**
   * Log the events the changes imply, and mark changed notes as uncommitted.
   * Default true. False is for changes that arrived from elsewhere (sync,
   * PLAN.md section 4, "What does not count").
   */
  readonly record?: boolean;
}

export interface IndexSummary {
  /** Indexable notes found (placed, with text, with a role, not excluded). */
  scanned: number;
  /** Notes whose text was parsed and written: new, changed, or all of them on a rebuild. */
  indexed: number;
  /** Notes removed from the index (text gone, unplaced, excluded or without a role). */
  removed: number;
  /** Notes rendered again only because names changed (a rename, move, create or delete elsewhere). */
  rerendered: number;
  /** Events this pass logged. An entry the log already held is counted but not stored twice. */
  events: { edit: number; mention: number };
  /** One line each, safe to print. */
  warnings: string[];
  /** Notes this pass marked as changed and not yet committed. */
  changed: NoteId[];
  /** True when this was a baseline pass (an empty index), which logs no events. */
  baseline: boolean;
  /** True when derived data was deleted and rebuilt. */
  rebuilt: boolean;
  /** What folding the event log into scores did afterwards. */
  folded: { events: number };
  /** A working folder's files that no note names, left alone (never excluded ones). */
  unknown: string[];
  /** A working folder's notes whose file is missing, left alone. */
  missing: { id: NoteId; path: string }[];
  /** A working folder's unknown files adopted as new notes before this pass. */
  adopted: { id: NoteId; path: string }[];
  /** Wall time of the pass, in milliseconds. */
  ms: number;
}

/** A deterministic log id: the same change described twice gets the same id. */
export async function derivedId(...parts: readonly (string | number)[]): Promise<string> {
  return `ix-${await sha256Hex(parts.join('\0'))}`;
}

/** An indexable note in a text listing, classified. */
export interface ListedNote {
  readonly id: NoteId;
  readonly path: string;
  readonly role: NoteRole;
  /** For a `dated` note or a dated `blog` post, its date (`YYYY-MM-DD`); otherwise null. */
  readonly date: string | null;
  readonly size: number;
  /** Whole Unix seconds (what notes and events record). */
  readonly mtime: number;
  /** `storage.contentFingerprint(entry)`. */
  readonly fingerprint: string;
  /** The stored form's hash, when the store knows it without reading. */
  readonly hash: string | undefined;
}

/**
 * Lists `text` and classifies each note by its current path in `names`.
 * Notes that are not placed, have no role, or are `excluded` are left out.
 * Sorted by path.
 */
export async function listNotes(
  text: NoteTextStore,
  names: NameView,
  classifier: markdown.RoleClassifier,
): Promise<Map<NoteId, ListedNote>> {
  const found: ListedNote[] = [];
  for (const entry of await text.list()) {
    const listed = classifyEntry(entry, names, classifier);
    if (listed) found.push(listed);
  }
  found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.id < b.id ? -1 : 1));
  return new Map(found.map((f) => [f.id, f]));
}

function classifyEntry(
  entry: TextEntry,
  names: NameView,
  classifier: markdown.RoleClassifier,
): ListedNote | null {
  const named = names.get(entry.id);
  if (!named || named.object !== 'note' || named.id !== entry.id || named.parent === null) {
    return null;
  }
  const path = names.path(entry.id);
  if (path === null) return null;
  const match = classifier.classify(path);
  if (!match || match.role === 'excluded') return null;
  return {
    id: entry.id,
    path,
    role: match.role,
    date: match.date ?? null,
    size: entry.size,
    mtime: entry.mtime,
    fingerprint: contentFingerprint(entry),
    hash: entry.hash,
  };
}

const placed = (names: NameView, id: NoteId): boolean => {
  const e = names.get(id);
  return e !== undefined && e.object === 'note' && e.parent !== null;
};

/** The comparable key of an object's name (notes and links as their bare name). */
const keyOf = (name: string | null): string | null =>
  name === null ? null : normalizeDanglingKey(name);

/**
 * The notes whose visible text may differ between `before` and `after`,
 * given the notes each object is linked from (`backlinks`): every note
 * linking to an id whose spelling changed, or whose placement changed.
 */
async function renderedDifferently(
  before: NameView,
  after: NameView,
  backlinks: (id: NoteId) => Promise<readonly NoteId[]>,
): Promise<Set<NoteId>> {
  const b = before.snapshot();
  const a = after.snapshot();
  // Two revisions of one history: only what the records between them named
  // (and what lies inside a changed folder) can differ.
  const sameHistory = b.lineage === a.lineage && b.revision <= a.revision;
  // Objects whose name, folder, target or path changed.
  const keys = new Set<string>();
  const candidates = new Set<NoteId>();
  const seen = new Set<string>();
  const consider = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const x = b.get(id);
    const y = a.get(id);
    const same =
      x !== undefined &&
      y !== undefined &&
      x.id === y.id &&
      x.parent === y.parent &&
      x.name === y.name &&
      x.target === y.target &&
      b.path(id) === a.path(id);
    if (same) return;
    for (const e of [x, y]) {
      if (!e) continue;
      const key = keyOf(e.name);
      if (key !== null) keys.add(key);
      if (e.object === 'note') candidates.add(e.id);
      if (e.object === 'link' && e.target !== undefined) candidates.add(e.target);
    }
    // A link to a note that was placed or unplaced starts or stops counting
    // as a name (a broken link is no name), so what shares its name may be
    // spelled differently. (A link that changed itself is considered anyway.)
    if (y?.object === 'note') {
      for (const l of a.linksTo(y.id)) {
        const key = keyOf(l.name);
        if (key !== null) keys.add(key);
      }
    }
    candidates.add(id);
  };
  if (sameHistory) {
    const stack: string[] = [];
    for (const id of a.changedSince(b.revision)) {
      consider(id);
      if (a.get(id)?.object === 'folder') stack.push(id);
    }
    // Everything inside a changed folder has a new path (or none).
    while (stack.length > 0) {
      for (const child of a.children(stack.pop() as string)) {
        consider(child.id);
        if (child.object === 'folder') stack.push(child.id);
      }
    }
  } else {
    for (const e of a.entries()) consider(e.id);
    for (const e of b.entries()) consider(e.id);
    for (const e of [...a.aliases(), ...b.aliases()]) consider(e.id);
  }
  // Everything sharing a changed name may now be spelled differently.
  if (keys.size > 0) {
    const sharing = (key: string): string[] => {
      if (!sameHistory) {
        const out: string[] = [];
        for (const view of [b, a]) {
          for (const e of view.entries()) if (keyOf(e.name) === key) out.push(e.id);
        }
        return out;
      }
      // An object with the key before and not after changed, so it was considered.
      return a.withNameKey(key);
    };
    for (const key of keys) {
      for (const id of sharing(key)) {
        for (const e of [b.get(id), a.get(id)]) {
          if (!e || e.id !== id || keyOf(e.name) !== key) continue;
          if (e.object === 'note') candidates.add(e.id);
          else if (e.object === 'link' && e.target !== undefined) candidates.add(e.target);
        }
      }
    }
  }
  const out = new Set<NoteId>();
  for (const id of candidates) {
    if (linkSpelling(b, id) === linkSpelling(a, id) && placed(b, id) === placed(a, id)) {
      continue;
    }
    for (const n of await backlinks(id)) out.add(n);
    // A note that links to itself is no backlink of its own, but renders the link.
    out.add(id);
    // A link to an alias is stored under the alias.
    for (const alias of a.aliasesOf(id)) for (const n of await backlinks(alias)) out.add(n);
  }
  return out;
}

/**
 * True when the stored index matches the listing exactly: a baseline exists,
 * the names revision is the same, the same notes, each with the same
 * fingerprint, path, role and date. Reads only.
 */
async function upToDate(
  stores: Stores,
  listing: ReadonlyMap<NoteId, ListedNote>,
  namesRevision: number,
  keep: ReadonlySet<NoteId>,
): Promise<boolean> {
  if ((await stores.indexMeta.get(META_BASELINE)) === undefined) return false;
  if ((await readIndexNamesRevision(stores.indexMeta)) !== namesRevision) return false;
  const notes = await stores.notes.listNotes();
  let kept = 0;
  const prints = await readFingerprints(stores.indexMeta);
  for (const note of notes) {
    const file = listing.get(note.id);
    if (!file) {
      if (keep.has(note.id)) {
        kept++;
        continue;
      }
      return false;
    }
    // A note rewritten by a scoped pass has an old fingerprint and its hash.
    if (
      prints[note.id] !== file.fingerprint &&
      (file.hash === undefined || file.hash !== note.contentHash)
    ) {
      return false;
    }
    if (file.path !== note.path || file.role !== note.role || file.date !== note.date) return false;
  }
  return notes.length - kept === listing.size;
}

type PassResult = Omit<IndexSummary, 'ms' | 'unknown' | 'missing' | 'adopted'>;

const emptyResult = (scanned: number): PassResult => ({
  scanned,
  indexed: 0,
  removed: 0,
  rerendered: 0,
  events: { edit: 0, mention: 0 },
  warnings: [],
  changed: [],
  baseline: false,
  rebuilt: false,
  folded: { events: 0 },
});

/** Index everything that changed. Runs inside `indexTransaction`. */
async function indexChanges(
  opts: IndexPassOptions,
  classifier: markdown.RoleClassifier,
  rebuild: boolean,
  pendingRemote: PendingRemote,
): Promise<PassResult> {
  const { stores, text, config, names } = opts;
  const nowFn = opts.now ?? unixNow;
  const now = nowFn();
  const load = opts.load ?? ((id: NoteId) => Promise.resolve(text.read(id)));
  const { indexMeta, meta, notes: noteStore, terms } = stores;
  const warnings: string[] = [];
  const keep = new Set(opts.keep ?? []);
  const forced = new Set([...(opts.ids ?? []), ...Object.keys(pendingRemote)]);
  const fromElsewhere = (id: NoteId, hash: string | null): boolean =>
    Object.hasOwn(pendingRemote, id) && pendingRemote[id] === hash;

  // --- Prior state: what the last pass stored.
  const baseline = (await indexMeta.get(META_BASELINE)) === undefined;
  const priorLinks = new Map<NoteId, NoteLink[]>();
  const linksBefore = async (id: NoteId): Promise<NoteLink[]> => {
    let l = priorLinks.get(id);
    if (!l) priorLinks.set(id, (l = await noteStore.linksFrom(id)));
    return l;
  };
  const indexRevision = await readIndexNamesRevision(indexMeta);

  // Notes that render differently because names changed.
  let rerender = new Set<NoteId>();
  let renderAll = false;
  let before: NameView | null = null;
  if (!rebuild && !baseline && indexRevision !== opts.namesRevision) {
    if (indexRevision === null || !opts.namesAt) {
      renderAll = true;
    } else {
      before = await opts.namesAt(indexRevision).catch(() => null);
      if (before === null) renderAll = true;
      else
        rerender = await renderedDifferently(before, names, async (id) => noteStore.backlinks(id));
    }
  }
  for (const id of opts.renamed ?? []) forced.add(id);

  // The notes to look at: with `only`, the given ones, the ones whose path
  // the names change moved, and the ones that render differently; else all.
  let scope: Set<NoteId> | null = null;
  if (
    opts.only === true &&
    !rebuild &&
    !baseline &&
    !renderAll &&
    indexRevision !== null &&
    Object.keys(pendingRemote).length === 0
  ) {
    const b = before?.snapshot();
    const a = names.snapshot();
    if (b === undefined || (b.lineage === a.lineage && b.revision <= a.revision)) {
      scope = new Set([...(opts.ids ?? []), ...rerender]);
      const changed = [...(opts.renamed ?? []), ...(b ? a.changedSince(b.revision) : [])];
      for (const id of changed) scope.add(id);
      for (const id of affectedNotes(a, changed)) scope.add(id);
    }
  }

  // A scoped pass neither needs the fingerprints (every note it looks at is
  // re-read) nor updates them: a note it rewrote is told apart by its hash
  // until the next full pass records its fingerprint (see `upToDate`).
  let prints: Record<NoteId, string> = scope ? {} : await readFingerprints(indexMeta);

  // Re-list under the lock: another process may have changed things.
  let files: Map<NoteId, ListedNote>;
  let prior: Map<NoteId, NoteRecord>;
  if (scope) {
    const found: ListedNote[] = [];
    prior = new Map();
    for (const id of scope) {
      const entry = await text.stat(id);
      const listed = entry ? classifyEntry(entry, names, classifier) : null;
      if (listed) found.push(listed);
      const was = await noteStore.getNote(id);
      if (was) prior.set(id, was);
    }
    found.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : x.id < y.id ? -1 : 1));
    files = new Map(found.map((f) => [f.id, f]));
  } else {
    files = await listNotes(text, names, classifier);
    prior = new Map((await noteStore.listNotes()).map((n) => [n.id, n]));
  }

  if (rebuild) {
    // Snapshot what the rebuild needs from the old index, then delete it.
    for (const id of prior.keys()) await linksBefore(id);
    await stores.resetIndex({ analyzer: config.analyzer });
    prints = {};
  }
  if (baseline && !rebuild) {
    if ((await meta.get(META_FIRST_INDEXED)) !== undefined) {
      warnings.push(
        'the index was empty, so changes made since the last pass were indexed but not logged as events',
      );
    }
  }
  const logEvents = !baseline && (opts.record ?? true);

  // --- Classify each listed note.
  interface Loaded {
    file: ListedNote;
    stored: string;
    hash: string;
  }
  const changedText = new Map<NoteId, Loaded>(); // indexed before, stored form differs
  const added = new Map<NoteId, Loaded>(); // not indexed before
  const sameText = new Map<NoteId, Loaded>(); // re-read, same hash (moved, renamed elsewhere, role change, rebuild)
  let rerendered = 0;

  for (const file of [...files.values()]) {
    const before = rebuild ? undefined : prior.get(file.id);
    const metaSame =
      before !== undefined &&
      before.path === file.path &&
      before.role === file.role &&
      before.date === file.date;
    const mustRender = renderAll || rerender.has(file.id);
    if (
      before &&
      !forced.has(file.id) &&
      metaSame &&
      !mustRender &&
      (prints[file.id] === file.fingerprint || file.hash === before.contentHash)
    ) {
      continue;
    }
    const stored = await load(file.id);
    if (stored === undefined) {
      files.delete(file.id); // vanished since the listing
      continue;
    }
    const loaded: Loaded = { file, stored, hash: file.hash ?? (await contentHash(stored)) };
    if (rebuild) {
      const was = prior.get(file.id);
      if (!was) added.set(file.id, loaded);
      else if (was.contentHash !== loaded.hash) changedText.set(file.id, loaded);
      else sameText.set(file.id, loaded);
    } else if (!before) added.set(file.id, loaded);
    else if (before.contentHash !== loaded.hash) changedText.set(file.id, loaded);
    else {
      sameText.set(file.id, loaded);
      if (metaSame && mustRender) rerendered++;
    }
  }

  // Notes to drop from the index: gone, unplaced, excluded or without a role.
  const gone = [...prior.keys()].filter((id) => !files.has(id) && !keep.has(id)).sort();
  for (const id of changedText.keys()) await linksBefore(id);

  // --- Writes.
  const logEntries: LogInput[] = [];
  const events = { edit: 0, mention: 0 };
  const client = config.clientId;
  const changed = new Set<NoteId>();

  for (const id of gone) {
    await noteStore.removeNote(id);
    await terms.removeSections(id);
    await noteStore.replaceLinks(id, []);
  }

  const isExcludedTarget = (id: NoteId): boolean => {
    const path = names.path(id);
    return path !== null && classifier.classify(path)?.role === 'excluded';
  };

  const isScoredTarget = (id: NoteId): boolean => {
    const path = names.path(id);
    if (path === null) return true; // unplaced: a dangling target or a deleted note
    return markdown.isScoredRole(classifier.classify(path)?.role);
  };

  const writeNote = async (loaded: Loaded): Promise<NoteLink[]> => {
    const { file, stored, hash } = loaded;
    const visible = render(stored, names);
    const parsed = markdown.parseNote(file.path, visible);
    await noteStore.upsertNote({
      id: file.id,
      path: file.path,
      title: parsed.title,
      contentHash: hash,
      mtime: file.mtime,
      role: file.role,
      date: file.date,
    });
    // Text the same as indexed (a moved note, say): keep its sections unless
    // they would change, so a folder move does not re-analyze every note in it.
    let same = false;
    if (!rebuild && sameText.has(file.id)) {
      const old = await terms.sectionsOf(file.id);
      same =
        old.length === parsed.sections.length &&
        old.every((o, i) => {
          const n = parsed.sections[i] as markdown.Section;
          return (
            o.title === parsed.title &&
            o.heading === n.heading &&
            o.body === n.body &&
            o.startLine === n.startLine &&
            o.endLine === n.endLine
          );
        });
    }
    if (!same) await terms.replaceSections(file.id, parsed.title, parsed.sections);
    // Links into excluded territory are not indexed (no backlink, no
    // dangling target, no mention can name an excluded note).
    const links: NoteLink[] = linkedIds(stored, names)
      .filter((t) => t !== file.id && !isExcludedTarget(t))
      .map((target) => ({ target, dangling: !placed(names, target) }));
    await noteStore.replaceLinks(file.id, links);
    return links;
  };

  const eventTime = (file: ListedNote): number => Math.max(0, Math.min(file.mtime, now));

  /** Edit and mention events for a note whose stored form is new or changed. */
  const logTextChange = async (
    loaded: Loaded,
    newLinks: readonly NoteLink[],
    oldLinks: readonly NoteLink[],
    oldHash: string,
  ): Promise<void> => {
    const { file, hash } = loaded;
    if (file.role === 'source') {
      if (oldHash !== '') {
        warnings.push(
          `source changed: ${file.path} (re-indexed; sources are immutable, no event logged)`,
        );
      }
      return;
    }
    if (!logEvents || fromElsewhere(file.id, hash)) return;
    const time = eventTime(file);
    if (markdown.isScoredRole(file.role)) {
      logEntries.push({
        id: await derivedId('edit', file.id, oldHash, hash, time),
        kind: 'edit',
        item: file.id,
        time,
        client,
      });
      events.edit++;
    }
    const before = new Set(oldLinks.map((l) => names.resolveAlias(l.target)));
    for (const link of newLinks) {
      const target = names.resolveAlias(link.target);
      if (before.has(target) || target === file.id) continue;
      if (!isScoredTarget(target)) continue;
      logEntries.push({
        id: await derivedId('mention', file.id, target, oldHash, hash, time),
        kind: 'mention',
        item: target,
        time,
        client,
      });
      events.mention++;
    }
  };

  let indexed = 0;
  for (const [id, loaded] of changedText) {
    const oldLinks = await linksBefore(id);
    const oldHash = (prior.get(id) as NoteRecord).contentHash;
    const links = await writeNote(loaded);
    indexed++;
    if (!fromElsewhere(id, loaded.hash)) changed.add(id);
    await logTextChange(loaded, links, oldLinks, oldHash);
  }
  for (const [id, loaded] of added) {
    const links = await writeNote(loaded);
    indexed++;
    if (!fromElsewhere(id, loaded.hash)) changed.add(id);
    await logTextChange(loaded, links, [], '');
  }
  for (const loaded of sameText.values()) {
    await writeNote(loaded);
    if (rebuild) indexed++;
  }
  // A note whose text is gone (deleted from a text store) is a change; one
  // that only left the index (unplaced, excluded) was recorded where that happened.
  for (const id of gone) {
    if ((await text.stat(id)) === undefined && !fromElsewhere(id, null) && placed(names, id)) {
      changed.add(id);
    }
  }

  // Notes not re-read whose links' `dangling` flags may be stale (a target
  // placed or unplaced since): rewrite their links from the stored list.
  if (!rebuild && scope === null && (rerender.size > 0 || renderAll)) {
    for (const id of files.keys()) {
      if (changedText.has(id) || added.has(id) || sameText.has(id)) continue;
      const links = await noteStore.linksFrom(id);
      const next = links.map((l) => ({ target: l.target, dangling: !placed(names, l.target) }));
      if (next.some((l, i) => l.dangling !== (links[i] as NoteLink).dangling)) {
        await noteStore.replaceLinks(id, next);
      }
    }
  }

  // --- Bookkeeping.
  if (!scope) {
    const nextPrints: Record<NoteId, string> = {};
    for (const file of files.values()) nextPrints[file.id] = file.fingerprint;
    for (const id of keep) if (prints[id] !== undefined) nextPrints[id] = prints[id] as string;
    await writeFingerprints(indexMeta, nextPrints);
  }
  await writeIndexNamesRevision(indexMeta, opts.namesRevision);
  // `resetIndex` deleted the marker on a rebuild; the rebuilt index has a baseline again.
  if (baseline || rebuild) await indexMeta.set(META_BASELINE, String(now));
  if ((await meta.get(META_FIRST_INDEXED)) === undefined) {
    await meta.set(META_FIRST_INDEXED, String(now));
  }

  if (logEntries.length > 0) await stores.events.append(logEntries, { now });

  const changedList = logEvents ? [...changed].sort() : [];
  if (changedList.length > 0) {
    await writeUncommitted(meta, [...(await readUncommitted(meta)), ...changedList]);
  }

  let folded = { events: 0 };
  if (rebuild) {
    // Refold inside the transaction, so no reader sees the scores half rebuilt.
    const f = await foldWithNames(stores.events, stores.scores, indexMeta, names, {
      ...foldOptions(config),
      canonical: true,
    });
    folded = { events: f.events };
  }

  return {
    // A scoped pass found only what it looked at.
    scanned: files.size,
    indexed,
    removed: gone.length,
    rerendered,
    events,
    warnings,
    changed: changedList,
    baseline,
    rebuilt: rebuild,
    folded,
  };
}

/**
 * Runs one index pass and folds the event log into scores. With nothing to
 * do it only reads. Safe to run from several processes at once.
 */
export async function runIndexPass(opts: IndexPassOptions): Promise<IndexSummary> {
  const started = performance.now();
  const { stores, config } = opts;
  let rebuild = opts.rebuild ?? false;
  const notes: string[] = [];
  if (!rebuild && stores.terms.analyzerMismatch(config.analyzer)) {
    rebuild = true;
    notes.push('the keyword index was built with other analyzer options, so it was rebuilt');
  }
  const classifier = opts.classifier ?? markdown.createRoleClassifier(config.roles);

  // Notes sync recorded as being written from elsewhere (./state.ts).
  const pendingRemote = await readPendingRemote(stores.meta);
  const hasPending = Object.keys(pendingRemote).length > 0;

  let result: PassResult;
  if (rebuild) {
    result = await stores.indexTransaction(() =>
      indexChanges(opts, classifier, true, pendingRemote),
    );
  } else {
    const forced = (opts.ids?.length ?? 0) > 0 || (opts.renamed?.length ?? 0) > 0 || hasPending;
    const listing = forced ? null : await listNotes(opts.text, opts.names, classifier);
    if (
      listing === null ||
      !(await upToDate(stores, listing, opts.namesRevision, new Set(opts.keep ?? [])))
    ) {
      result = await stores.indexTransaction(() =>
        indexChanges(opts, classifier, false, pendingRemote),
      );
    } else {
      result = emptyResult(listing.size);
    }
  }

  // The pass has indexed those notes and committed: they are no longer pending.
  if (hasPending) await clearPendingRemote(stores.meta, pendingRemote);

  const fold = await foldWithNames(
    stores.events,
    stores.scores,
    stores.indexMeta,
    opts.names,
    foldOptions(config),
  );
  return {
    ...result,
    warnings: [...notes, ...result.warnings],
    folded: { events: result.folded.events + fold.events },
    rebuilt: result.rebuilt || fold.rebuilt,
    unknown: [],
    missing: [],
    adopted: [],
    ms: Math.round((performance.now() - started) * 10) / 10,
  };
}
