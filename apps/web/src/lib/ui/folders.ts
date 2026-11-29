// What renaming or moving a folder will change, worked out before anything is
// changed, for the confirmation (PLAN.md section 4: a folder rename or move is
// one change, writes name records only, and rewrites the role patterns that
// name the folder). Pure.

import type { RolePatterns } from './paths.ts';

/** A role pattern rewritten for a folder that moves (the engine's own rule). */
export function rewritePattern(pattern: string, from: string, to: string): string {
  const lead = /^(?:\.\/|\/)*/.exec(pattern)?.[0] ?? '';
  const rest = pattern.slice(lead.length);
  if (rest === from) return lead + to;
  if (rest.startsWith(`${from}/`)) return lead + to + rest.slice(from.length);
  return pattern;
}

export interface FolderMovePreview {
  /** Notes inside the folder, at any depth: they move with it. */
  readonly notes: number;
  /** Folders inside it, at any depth. */
  readonly folders: number;
  /** Other names of notes (links) inside it: they move too. */
  readonly others: number;
  /** Role patterns that name the folder, and what they become. */
  readonly patterns: readonly {
    readonly role: string;
    readonly from: string;
    readonly to: string;
  }[];
}

/** A folder path as the engine takes it: no leading, trailing or doubled slashes. */
export function cleanFolderPath(path: string): string {
  return path
    .trim()
    .split('/')
    .filter((s) => s !== '')
    .join('/');
}

/** What moving the folder `from` to `to` would change. */
export function previewFolderMove(
  from: string,
  to: string,
  inside: {
    readonly notes: readonly string[];
    readonly folders: readonly string[];
    readonly others: readonly string[];
  },
  roles: RolePatterns,
): FolderMovePreview {
  const prefix = `${from}/`;
  const count = (paths: readonly string[]) => paths.filter((p) => p.startsWith(prefix)).length;
  const patterns: { role: string; from: string; to: string }[] = [];
  if (to !== '' && to !== from) {
    for (const [role, list] of Object.entries(roles)) {
      for (const p of list ?? []) {
        const q = rewritePattern(p, from, to);
        if (q !== p) patterns.push({ role, from: p, to: q });
      }
    }
  }
  return {
    notes: count(inside.notes),
    folders: count(inside.folders),
    others: count(inside.others),
    patterns,
  };
}
