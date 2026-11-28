// Resolves a wiki-link target to a note path, or to a dangling key.

import { baseName, dirName, normalizePath, stripMd } from './paths.js';

export type LinkResolution =
  | {
      kind: 'resolved';
      /** The note path the link points to. */
      path: string;
      /** Which rule matched: exact brain path, path relative to the source, or base name. */
      rule: 'exact' | 'relative' | 'name';
      /** True when several notes matched by name and one was picked. */
      ambiguous: boolean;
      /** Every note that matched by name, sorted, when ambiguous. */
      candidates?: string[];
    }
  | {
      kind: 'dangling';
      /** The normalized target text that keys the dangling item. */
      key: string;
    };

export interface LinkResolver {
  /** Resolves `target` (as written in a link, without heading or alias) from `sourcePath`. */
  resolve(target: string, sourcePath: string): LinkResolution;
}

// eslint-disable-next-line no-control-regex
const ASCII = /^[\u0000-\u007f]*$/;

/** `s.normalize('NFC')`, without the cost for plain ASCII (which NFC never changes). */
export function nfc(s: string): string {
  return ASCII.test(s) ? s : s.normalize('NFC');
}

/** Case- and Unicode-normalization-insensitive form used for name matching. */
export function foldName(s: string): string {
  return nfc(s).toLowerCase();
}

const fold = foldName;

/**
 * The key of a dangling link: trimmed, any `.md` suffix dropped, Unicode NFC,
 * lower-cased, and inner whitespace runs collapsed to one space.
 */
export function normalizeDanglingKey(target: string): string {
  return fold(stripMd(target.trim()).trim()).replace(/\s+/g, ' ');
}

/**
 * How a dangling link's target is shown, and what a note created from it is
 * called: the text as written, trimmed, without a `.md` suffix, Unicode NFC,
 * inner whitespace runs collapsed, but with its capitals kept. Its
 * `normalizeDanglingKey` is the link's key.
 */
export function danglingDisplay(target: string): string {
  return nfc(stripMd(target.trim()).trim()).replace(/\s+/g, ' ');
}

/** The item a resolution refers to: the resolved path, or the dangling key. */
export function resolutionItem(resolution: LinkResolution): string {
  return resolution.kind === 'resolved' ? resolution.path : resolution.key;
}

function byLengthThenName(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Builds a resolver for a brain's note paths (brain-relative, `/` separators).
 * Lookups use precomputed maps, so each `resolve` costs little more than a few
 * map reads. Rules, in order:
 *
 * 1. `exact`: the target is a brain-relative path, with or without `.md`. A
 *    leading `/` is allowed.
 * 2. `relative`: the target is relative to the source note's folder (`./` and
 *    `../` allowed; climbing above the brain root never matches).
 * 3. `name`: the target's last segment matches a note's file name without
 *    `.md`, ignoring case. A target with folders must also match the end of the
 *    note's path on a segment boundary. With several matches, prefer the source
 *    note's folder, then the shortest path, then alphabetical order, and flag
 *    the result as ambiguous.
 *
 * Anything else is dangling, keyed by `normalizeDanglingKey`.
 */
export function createLinkResolver(paths: Iterable<string>): LinkResolver {
  return new PathResolver(paths);
}

/**
 * A `createLinkResolver` resolver whose paths can be added and removed, and
 * copied cheaply (the copy shares unchanged name lists until it changes
 * them), so a resolver for one revision of a brain's names can be derived
 * from the previous revision's.
 */
export class PathResolver implements LinkResolver {
  /** NFC path -> path. */
  #exact: Map<string, string>;
  /** Folded base name without .md -> paths, sorted by length then name. */
  #byName: Map<string, string[]>;
  /** Lists this resolver may change in place (the others are shared with a copy). */
  #owned: Set<string[]>;

  constructor(paths: Iterable<string> = []) {
    this.#exact = new Map();
    this.#byName = new Map();
    this.#owned = new Set();
    for (const path of paths) {
      this.#exact.set(nfc(path), path);
      const key = fold(stripMd(baseName(path)));
      const list = this.#byName.get(key);
      if (list) list.push(path);
      else {
        const fresh = [path];
        this.#byName.set(key, fresh);
        this.#owned.add(fresh);
      }
    }
    for (const list of this.#byName.values()) list.sort(byLengthThenName);
  }

  /** An independent resolver over the same paths. */
  copy(): PathResolver {
    const c = new PathResolver();
    c.#exact = new Map(this.#exact);
    c.#byName = new Map(this.#byName);
    // Neither may now change a list in place: both share them.
    this.#owned = new Set();
    return c;
  }

  #list(key: string): string[] {
    let list = this.#byName.get(key);
    if (!list) {
      list = [];
      this.#byName.set(key, list);
      this.#owned.add(list);
    } else if (!this.#owned.has(list)) {
      list = [...list];
      this.#byName.set(key, list);
      this.#owned.add(list);
    }
    return list;
  }

  add(path: string): void {
    this.#exact.set(nfc(path), path);
    const list = this.#list(fold(stripMd(baseName(path))));
    let i = 0;
    while (i < list.length && byLengthThenName(list[i] as string, path) < 0) i++;
    if (list[i] !== path) list.splice(i, 0, path);
  }

  remove(path: string): void {
    const exact = nfc(path);
    if (this.#exact.get(exact) === path) this.#exact.delete(exact);
    const key = fold(stripMd(baseName(path)));
    if (!this.#byName.has(key)) return;
    const list = this.#list(key);
    const i = list.indexOf(path);
    if (i >= 0) list.splice(i, 1);
    if (list.length === 0) {
      this.#byName.delete(key);
      this.#owned.delete(list);
    }
  }

  #lookup(candidate: string): string | undefined {
    const n = nfc(candidate);
    return this.#exact.get(n) ?? this.#exact.get(`${n}.md`);
  }

  resolve(rawTarget: string, sourcePath: string): LinkResolution {
    const target = rawTarget.trim();
    const normalized = target === '' ? null : normalizePath(target);

    if (normalized) {
      const hit = this.#lookup(normalized);
      if (hit !== undefined)
        return { kind: 'resolved', path: hit, rule: 'exact', ambiguous: false };
    }

    if (target !== '' && !target.startsWith('/')) {
      const folder = dirName(sourcePath);
      const relative = normalizePath(folder === '' ? target : `${folder}/${target}`);
      if (relative) {
        const hit = this.#lookup(relative);
        if (hit !== undefined) {
          return { kind: 'resolved', path: hit, rule: 'relative', ambiguous: false };
        }
      }
    }

    if (normalized) {
      const wanted = fold(stripMd(normalized));
      let candidates = this.#byName.get(fold(stripMd(baseName(normalized)))) ?? [];
      if (wanted.includes('/')) {
        candidates = candidates.filter((p) => {
          const f = fold(stripMd(p));
          return f === wanted || f.endsWith(`/${wanted}`);
        });
      }
      if (candidates.length === 1) {
        return {
          kind: 'resolved',
          path: candidates[0] as string,
          rule: 'name',
          ambiguous: false,
        };
      }
      if (candidates.length > 1) {
        const folder = dirName(sourcePath);
        const local = candidates.filter((p) => dirName(p) === folder);
        const path = (local[0] ?? candidates[0]) as string;
        return {
          kind: 'resolved',
          path,
          rule: 'name',
          ambiguous: true,
          candidates: [...candidates].sort(),
        };
      }
    }

    return { kind: 'dangling', key: normalizeDanglingKey(target) };
  }
}

/** Resolves one link. Builds a resolver each call: use `createLinkResolver` for many links. */
export function resolveLink(
  target: string,
  sourcePath: string,
  paths: Iterable<string>,
): LinkResolution {
  return createLinkResolver(paths).resolve(target, sourcePath);
}
