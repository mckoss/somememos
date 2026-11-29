// `[[wiki link]]` helpers for the UI: resolving typed targets with the same
// rules as the engine (core's resolver, over the notes and their other names),
// and what to insert when completing a link so that it reads back to the
// note it was picked for.
//
// The engine resolves a link once, when the note is saved, and renders it as
// the note's current name afterwards (PLAN.md section 4). The UI only needs
// these rules for text that is not saved yet (the editor's preview and
// autocomplete) and to turn a rendered name into the note's path for a link.

import { markdown, type engine } from '@somememos/core';

type NoteTitle = engine.NoteTitle;

/** A second name for a note, as the UI keeps it (`engine.LinkObjectView`). */
export interface OtherName {
  /** The link's own path (`a/CLAUDE.md`). */
  readonly path: string;
  /** The note it leads to; null when broken. */
  readonly targetPath: string | null;
}

function baseNameNoMd(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '');
}

export type Resolved =
  | { readonly kind: 'note'; readonly path: string }
  | { readonly kind: 'missing'; readonly target: string };

/** The brain's names, for resolving and spelling links in the page. */
export interface LinkIndex {
  /** Resolves a typed target from the note at `sourcePath`, following other names to their note. */
  resolve(target: string, sourcePath: string): Resolved;
  /**
   * How a link to the note at `path` is written so that it reads back to it
   * from any note: its file name when that alone finds it, else its path
   * without `.md` (the engine's `names.linkSpelling`).
   */
  spelling(path: string): string;
}

/** Builds a `LinkIndex` over the notes' paths and their other names. */
export function createLinkIndex(
  notes: Iterable<string>,
  others: readonly OtherName[] = [],
): LinkIndex {
  const noteAt = new Map<string, string>();
  for (const p of notes) noteAt.set(p, p);
  // A broken link is left out, so its name resolves as though it were not there.
  for (const o of others) if (o.targetPath !== null) noteAt.set(o.path, o.targetPath);
  const resolver = markdown.createLinkResolver(noteAt.keys());
  const spellings = new Map<string, string>();
  return {
    resolve(target, sourcePath) {
      const r = resolver.resolve(target, sourcePath);
      if (r.kind !== 'resolved') return { kind: 'missing', target };
      return { kind: 'note', path: noteAt.get(r.path) ?? r.path };
    },
    spelling(path) {
      const known = spellings.get(path);
      if (known !== undefined) return known;
      const name = baseNameNoMd(path);
      const r = resolver.resolve(name, '');
      const unique =
        r.kind === 'resolved' &&
        noteAt.get(r.path) === path &&
        (r.rule === 'exact' || (r.rule === 'name' && !r.ambiguous));
      const spelling = unique && !/[[\]|#`]/.test(name) ? name : path.replace(/\.md$/i, '');
      spellings.set(path, spelling);
      return spelling;
    },
  };
}

/**
 * The text to put inside `[[…]]` for a note: its file name when no other note
 * (or other name of a note) shares it, case-insensitively, else its full path
 * without `.md`.
 */
export function linkTextFor(
  path: string,
  titles: readonly Pick<NoteTitle, 'path'>[],
  others: readonly OtherName[] = [],
): string {
  return createLinkIndex(
    titles.map((t) => t.path),
    others,
  ).spelling(path);
}

export interface LinkCompletion {
  readonly label: string;
  readonly detail: string;
  /** What goes between `[[` and `]]`. */
  readonly insert: string;
}

/**
 * Notes matching what has been typed after `[[`, best first: titles or file
 * names that start with it, then ones that contain it anywhere. A note's
 * other name matches too, and completes to the note's own name, which is how
 * the link will read once saved.
 */
export function linkCompletions(
  typed: string,
  titles: readonly NoteTitle[],
  limit = 30,
  others: readonly OtherName[] = [],
): LinkCompletion[] {
  const q = typed.trim().toLowerCase();
  const index = createLinkIndex(
    titles.map((t) => t.path),
    others,
  );
  const scoreOf = (title: string, name: string, path: string): number => {
    if (q === '') return 0;
    if (title.startsWith(q) || name.startsWith(q)) return 3;
    if (title.split(/\s+/).some((w) => w.startsWith(q))) return 2;
    if (title.includes(q) || path.includes(q)) return 1;
    return -1;
  };
  const byPath = new Map(titles.map((t) => [t.path, t]));
  const scored: { t: NoteTitle; score: number; via: string | null }[] = [];
  for (const t of titles) {
    const score = scoreOf(
      t.title.toLowerCase(),
      baseNameNoMd(t.path).toLowerCase(),
      t.path.toLowerCase(),
    );
    if (score >= 0) scored.push({ t, score, via: null });
  }
  if (q !== '') {
    for (const o of others) {
      const t = o.targetPath === null ? undefined : byPath.get(o.targetPath);
      if (!t) continue;
      const name = baseNameNoMd(o.path).toLowerCase();
      const score = name.startsWith(q) ? 3 : o.path.toLowerCase().includes(q) ? 1 : -1;
      if (score >= 0 && !scored.some((s) => s.t === t && s.score >= score)) {
        scored.push({ t, score, via: o.path });
      }
    }
  }
  // Memos first among equals: dated entries and sources are linked less often.
  const roleRank = (t: NoteTitle) =>
    (t.role as string) === 'memo' ? 0 : (t.role as string) === 'dated' ? 2 : 1;
  scored.sort(
    (a, b) =>
      b.score - a.score || roleRank(a.t) - roleRank(b.t) || a.t.title.localeCompare(b.t.title),
  );
  const seen = new Set<string>();
  const out: LinkCompletion[] = [];
  for (const { t, via } of scored) {
    if (seen.has(t.path)) continue;
    seen.add(t.path);
    out.push({
      label: t.title,
      detail: via ? `${t.path} (also called ${via})` : t.path,
      insert: index.spelling(t.path),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** The partial link target before the cursor, if the cursor is inside an open `[[`. */
export function openLinkBefore(
  lineTextBeforeCursor: string,
): { typed: string; from: number } | null {
  const m = /(?:^|[^\\])\[\[([^[\]|#\n]*)$/.exec(lineTextBeforeCursor);
  if (!m) return null;
  const typed = m[1] ?? '';
  return { typed, from: lineTextBeforeCursor.length - typed.length };
}

/** Resolves link targets from one note, with the engine's rules. */
export function createResolver(
  paths: Iterable<string>,
  sourcePath: string,
  others: readonly OtherName[] = [],
): (target: string) => Resolved {
  const index = createLinkIndex(paths, others);
  return (target) => index.resolve(target, sourcePath);
}
