// Stored text and visible text. The stored form of a note links by id
// (`[[id:n_…#Heading|label]]`); the visible form links by name. These turn one
// into the other, and respell a working file when names change.

import { wikiLinkSpans } from '../markdown/links.js';
import { hasNonMarkdownExtension } from '../markdown/paths.js';
import { createLinkResolver, danglingDisplay, type LinkResolver } from '../markdown/resolve.js';
import { idGenerator, isNoteId, type IdGenerator } from './ids.js';
import { createNoteRecord, validateDanglingName, type NameRecord } from './records.js';
import type { NameSnapshot, NameView } from './table.js';

/** The prefix of a link target in stored form. */
export const ID_TARGET_PREFIX = 'id:';

/** The note id a target in stored form names (`id:n_…`), or null for any other target. */
export function idFromTarget(target: string): string | null {
  if (!target.startsWith(ID_TARGET_PREFIX)) return null;
  const id = target.slice(ID_TARGET_PREFIX.length);
  return isNoteId(id) ? id : null;
}

/** How a typed link target reads back. */
export type TargetResolution =
  | {
      kind: 'id';
      /** The note it names. */
      id: string;
      /**
       * How: already in `id:` form, in `id:` form naming an alias (`id` is
       * then its survivor), by one of the link resolution rules (a link's
       * name counts as its target note's), or bound to an existing unplaced
       * note by its dangling key.
       */
      how: 'id' | 'alias' | 'exact' | 'relative' | 'name' | 'dangling';
      /** True when the name rule picked one of several candidates. */
      ambiguous: boolean;
    }
  /** Nothing matches: reading back creates an unplaced note with this key and name. */
  | { kind: 'new'; key: string; name: string }
  /**
   * Left as typed: an attachment (`photo.png`) that names no note, or a target
   * that cannot become a note's name.
   */
  | { kind: 'keep' };

interface Cache {
  resolver: LinkResolver;
  /** Resolver path -> note id (a link's path maps to its target). */
  noteAt: Map<string, string>;
  spellings: Map<string, string>;
}

const caches = new WeakMap<NameSnapshot, Cache>();

function cacheFor(snapshot: NameSnapshot): Cache {
  let cache = caches.get(snapshot);
  if (cache) return cache;
  const noteAt = new Map<string, string>();
  for (const note of snapshot.notes()) {
    const path = snapshot.path(note.id);
    if (path !== null) noteAt.set(path, note.id);
  }
  // A link is another file name for its note. A broken link is left out, so
  // its name resolves as though it were not there.
  for (const link of snapshot.links()) {
    const note = snapshot.noteFor(link.id);
    const path = snapshot.path(link.id);
    if (note !== undefined && path !== null) noteAt.set(path, note);
  }
  cache = { resolver: createLinkResolver(noteAt.keys()), noteAt, spellings: new Map() };
  caches.set(snapshot, cache);
  return cache;
}

/** The linking note's path: `source` is a note id (looked up in `view`) or a path. */
function sourcePath(view: NameView, source: string): string {
  if (isNoteId(source)) return view.path(source) ?? '';
  return source;
}

/**
 * Resolves a typed link target (without heading or label) from the note at
 * `source` (a note id, or a path such as `a/b/Note.md`; an unplaced note
 * links from the root). The rules are those of `markdown/resolve`, run against
 * the table's placed notes and the links that lead to them.
 */
export function resolveTarget(view: NameView, target: string, source: string): TargetResolution {
  const id = idFromTarget(target);
  if (id !== null) {
    const survivor = view.resolveAlias(id);
    return survivor === id
      ? { kind: 'id', id, how: 'id', ambiguous: false }
      : { kind: 'id', id: survivor, how: 'alias', ambiguous: false };
  }
  const snapshot = view.snapshot();
  const cache = cacheFor(snapshot);
  const r = cache.resolver.resolve(target, sourcePath(snapshot, source));
  if (r.kind === 'resolved') {
    return {
      kind: 'id',
      id: cache.noteAt.get(r.path) as string,
      how: r.rule,
      ambiguous: r.ambiguous,
    };
  }
  if (hasNonMarkdownExtension(target)) return { kind: 'keep' };
  const bound = snapshot.danglingByKey(r.key)[0];
  if (bound !== undefined) return { kind: 'id', id: bound, how: 'dangling', ambiguous: false };
  const name = danglingDisplay(target);
  if (validateDanglingName(name) !== null) return { kind: 'keep' };
  return { kind: 'new', key: r.key, name };
}

const UNSAFE = /[[\]|#`\n\r]/;

/**
 * True when `s` can stand as a link target exactly as it is: the link parser
 * reads it back unchanged, and it cannot pair with text around it. That rules
 * out `[`, `]`, `|`, `#`, backticks (which could open a code span), line
 * breaks, outer whitespace, a trailing backslash (it would escape a following
 * `|`) and the `id:` form.
 */
function isSafeTarget(s: string): boolean {
  return (
    s !== '' && !UNSAFE.test(s) && s.trim() === s && !s.endsWith('\\') && idFromTarget(s) === null
  );
}

/** No empty, `.` or `..` segments and no leading `/`: the resolver reads it as written. */
function isPlainPath(s: string): boolean {
  return s.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * How a link to note `id` is written in visible text: the note's own name
 * when that alone finds it (no other note or link has the same name, under
 * the resolver's case and Unicode folding), else its full path from the root
 * without `.md`; an unplaced note as its name. Names of links are never used.
 *
 * Every spelling is checked by reading it back: it must resolve to `id` from
 * any linking note. When neither form can (the name holds a character special
 * to wiki-links, `[ ] | #` or a backtick; or an unplaced note's name now finds
 * a placed note, or another unplaced note with the same key comes first; or
 * the id is not a note in this table), the link stays `id:…`. An alias is
 * spelled as its survivor (and, failing that, as `id:` of the survivor).
 */
export function linkSpelling(view: NameView, id: string): string {
  const snapshot = view.snapshot();
  id = snapshot.resolveAlias(id);
  const cache = cacheFor(snapshot);
  const cached = cache.spellings.get(id);
  if (cached !== undefined) return cached;
  const spelling = computeSpelling(snapshot, id);
  cache.spellings.set(id, spelling);
  return spelling;
}

function computeSpelling(snapshot: NameSnapshot, id: string): string {
  const fallback = `${ID_TARGET_PREFIX}${id}`;
  const entry = snapshot.get(id);
  if (!entry || entry.object !== 'note' || entry.name === null) return fallback;
  const candidates: string[] = [entry.name];
  if (entry.parent !== null) {
    const path = snapshot.path(id);
    if (path === null) return fallback;
    candidates.push(path.slice(0, -'.md'.length));
  }
  for (const c of candidates) {
    if (!isSafeTarget(c)) continue;
    if (entry.parent === null && !isPlainPath(c)) continue;
    // From the root, the relative rule is the exact rule. An exact match wins
    // from every folder, and so does an unambiguous name or dangling key;
    // that makes the spelling independent of the linking note.
    const r = resolveTarget(snapshot, c, '');
    if (r.kind !== 'id' || r.id !== id) continue;
    if (r.how === 'exact' || r.how === 'dangling' || (r.how === 'name' && !r.ambiguous)) return c;
  }
  return fallback;
}

/** Replaces `[start, end)` ranges of `text`, given in ascending order. */
function splice(text: string, edits: readonly { start: number; end: number; with: string }[]) {
  let out = '';
  let last = 0;
  for (const e of edits) {
    out += text.slice(last, e.start) + e.with;
    last = e.end;
  }
  return out + text.slice(last);
}

/**
 * Stored text to visible text: every `id:` link target becomes the note's
 * spelling (`linkSpelling`). Ids the table does not know as notes stay `id:…`;
 * other targets, headings, labels and everything in code are unchanged.
 */
export function render(storedText: string, view: NameView): string {
  const edits: { start: number; end: number; with: string }[] = [];
  for (const span of wikiLinkSpans(storedText)) {
    const id = idFromTarget(span.target);
    if (id === null) continue;
    const spelling = linkSpelling(view, id);
    if (spelling !== span.target) {
      edits.push({ start: span.targetStart, end: span.targetEnd, with: spelling });
    }
  }
  return edits.length === 0 ? storedText : splice(storedText, edits);
}

export interface ReadBackOptions {
  /** Makes ids for new unplaced notes. Defaults to Web Crypto. */
  newId?: IdGenerator;
  /**
   * The id for a new unplaced note with this dangling key and name, in place
   * of `newId`: for a conversion or import that must give the same id on
   * every run (`derivedId`).
   */
  danglingId?: (key: string, name: string) => string;
  /**
   * True for a typed target (as written, without heading or label) that must
   * stay as typed, linked from the note at `sourcePath`: a link into excluded
   * territory (PLAN.md section 4: excluded notes keep their links as typed, so
   * their names never reach another replica). Not asked for targets already
   * in `id:` form.
   */
  keepTarget?: (target: string, sourcePath: string) => boolean;
}

export interface ReadBackResult {
  /** The stored form. */
  text: string;
  /**
   * Create records for the unplaced notes (dangling targets) the text needs,
   * in order of first use. Apply them before rendering the text.
   */
  records: NameRecord[];
}

/**
 * Visible text to stored text, resolving each link target from the note at
 * `source` (a note id, or its path) against `view`, which should be the names
 * revision the text was rendered at. A target becomes `id:<note id>`; one that
 * matches nothing binds to an existing unplaced note with its dangling key, or
 * else to a new one (returned as a record). Same-note links (`[[#heading]]`),
 * attachments that name no note, targets `keepTarget` keeps, and targets
 * already in `id:` form are left alone, except that an `id:` naming an alias
 * becomes its survivor: stored text read back never names an alias. Only
 * targets change: headings, labels and every other character are kept exactly.
 */
export function readBack(
  visibleText: string,
  view: NameView,
  source: string,
  options: ReadBackOptions = {},
): ReadBackResult {
  const snapshot = view.snapshot();
  const records: NameRecord[] = [];
  const created = new Map<string, string>(); // dangling key -> new id
  let newId = options.newId;
  const keep = options.keepTarget;
  const from = keep ? sourcePath(snapshot, source) : '';
  const edits: { start: number; end: number; with: string }[] = [];
  for (const span of wikiLinkSpans(visibleText)) {
    if (keep && idFromTarget(span.target) === null && keep(span.target, from)) continue;
    const r = resolveTarget(snapshot, span.target, source);
    let id: string;
    if (r.kind === 'keep') continue;
    if (r.kind === 'id') {
      if (r.how === 'id') continue;
      id = r.id;
    } else {
      const existing = created.get(r.key);
      if (existing !== undefined) id = existing;
      else if (options.danglingId) {
        id = options.danglingId(r.key, r.name);
        created.set(r.key, id);
        records.push(createNoteRecord(id, null, r.name));
      } else {
        newId ??= idGenerator();
        id = newId('note');
        created.set(r.key, id);
        records.push(createNoteRecord(id, null, r.name));
      }
    }
    edits.push({ start: span.targetStart, end: span.targetEnd, with: `${ID_TARGET_PREFIX}${id}` });
  }
  return { text: edits.length === 0 ? visibleText : splice(visibleText, edits), records };
}

export interface RespellResult {
  text: string;
  changed: boolean;
}

/**
 * Rewrites a working file rendered under `oldView` so that it means the same
 * under `newView`. Only a link target whose resolution would change (it would
 * now find another note, or none; a note merged since counts as its survivor)
 * is rewritten, to `newView`'s spelling of the note it found before. Every other byte stays as typed. A target that found
 * no note before (one that would create a dangling note, or an attachment)
 * is left alone. `source` is the file's note id (looked up in each view, so a
 * file that moved resolves from its new folder) or its path.
 */
export function respell(
  visibleText: string,
  oldView: NameView,
  newView: NameView,
  source: string,
): RespellResult {
  const before = oldView.snapshot();
  const after = newView.snapshot();
  const edits: { start: number; end: number; with: string }[] = [];
  for (const span of wikiLinkSpans(visibleText)) {
    const was = resolveTarget(before, span.target, source);
    if (was.kind !== 'id' || was.how === 'id' || was.how === 'alias') continue;
    const now = resolveTarget(after, span.target, source);
    // A note merged since is the same note as its survivor.
    if (now.kind === 'id' && now.id === after.resolveAlias(was.id)) continue;
    edits.push({ start: span.targetStart, end: span.targetEnd, with: linkSpelling(after, was.id) });
  }
  if (edits.length === 0) return { text: visibleText, changed: false };
  return { text: splice(visibleText, edits), changed: true };
}

/**
 * The note ids that stored text links to, each once, in order of first
 * appearance. Given a `view`, each id is resolved through its aliases first
 * (`resolveAlias`), so a link to an alias counts as one to its survivor.
 */
export function linkedIds(storedText: string, view?: NameView): string[] {
  const ids = new Set<string>();
  if (!storedText.includes(ID_TARGET_PREFIX)) return [];
  const snapshot = view?.snapshot();
  for (const span of wikiLinkSpans(storedText)) {
    const id = idFromTarget(span.target);
    if (id !== null) ids.add(snapshot ? snapshot.resolveAlias(id) : id);
  }
  return [...ids];
}
