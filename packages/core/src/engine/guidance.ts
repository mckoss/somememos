// Guidance for agents (PLAN.md section 4, "Guidance for agents";
// IMPLEMENTATION.md B.5): which of the default places (`AGENTS.md`,
// `preferences/`, `skills/`) and guide patterns a second brain has. Pure:
// the engine reads the names and the config, and makes what is missing only
// when asked (`Engine.createGuidance`). Isomorphic.

import * as markdown from '../markdown/index.js';
import type { NameView } from '../names/table.js';
import type { GuidancePlace, GuidanceStatus } from './types.js';

/** A default place, its pattern, and a path inside it to classify. */
interface PlaceSpec {
  readonly path: string;
  readonly object: 'note' | 'folder';
  readonly pattern: string;
  /** A note path the place's role is judged by. */
  readonly probe: string;
}

export const GUIDANCE_PLACES: readonly PlaceSpec[] = Object.freeze([
  { path: 'AGENTS.md', object: 'note', pattern: 'AGENTS.md', probe: 'AGENTS.md' },
  { path: 'preferences', object: 'folder', pattern: 'preferences/', probe: 'preferences/x.md' },
  { path: 'skills', object: 'folder', pattern: 'skills/', probe: 'skills/x/SKILL.md' },
]);

/** The pattern that makes everything a memo, added when a config that declared no roles gains one. */
export const ALL_MEMO_PATTERN = '**';

/** The text of a new `AGENTS.md`. Invented, and short: the owner replaces it. */
export const AGENTS_STARTER_TEXT = `# Instructions for agents

What every agent working with this second brain should know: how I like work
done, what to check first, and what never to do. Write it here once and it
reaches every machine an agent runs on.

- Preferences for one application, tool or topic go in \`preferences/\`, one note each.
- Skills go in \`skills/\`, one folder each with a \`SKILL.md\`.
`;

/**
 * `roles` with `patterns` added to the guide role. When `roles` declares no
 * pattern at all (every note a memo), `**` is declared as a memo pattern
 * too, so every other note keeps its role.
 */
export function withGuidePatterns(
  roles: markdown.FolderRolesConfig,
  patterns: readonly string[],
): { roles: markdown.FolderRolesConfig; memoPattern: string | null } {
  const declared = markdown.createRoleClassifier(roles).declared;
  const next: markdown.FolderRolesConfig = {
    ...roles,
    guide: [...(roles.guide ?? []), ...patterns],
  };
  if (declared || patterns.length === 0) return { roles: next, memoPattern: null };
  return { roles: { ...next, memo: [ALL_MEMO_PATTERN] }, memoPattern: ALL_MEMO_PATTERN };
}

/** The guidance status of a second brain with these names and roles (see `GuidanceStatus`). */
export function guidanceStatus(
  view: NameView,
  roles: markdown.FolderRolesConfig,
  isExcluded: (id: string) => boolean,
): GuidanceStatus {
  const now = markdown.createRoleClassifier(roles);
  const places: GuidancePlace[] = [];
  const missingPatterns: string[] = [];
  for (const spec of GUIDANCE_PLACES) {
    const role = now.classify(spec.probe)?.role ?? null;
    const needsPattern = role !== 'guide';
    const guideable =
      !needsPattern ||
      markdown
        .createRoleClassifier(withGuidePatterns(roles, [spec.pattern]).roles)
        .classify(spec.probe)?.role === 'guide';
    const found = view.lookup(spec.path);
    const entry = found === undefined ? undefined : view.get(found);
    const fits =
      entry === undefined ||
      (spec.object === 'folder' ? entry.object === 'folder' : entry.object !== 'folder');
    const blocked =
      role === 'excluded' || !guideable || !fits || (found !== undefined && isExcluded(found));
    if (!blocked && needsPattern) missingPatterns.push(spec.pattern);
    places.push({
      path: spec.path,
      object: spec.object,
      state: blocked ? 'blocked' : found !== undefined ? 'present' : 'missing',
      id: blocked || found === undefined ? null : found,
      role: role === 'excluded' ? 'excluded' : role,
    });
  }
  return {
    patterns: [...(roles.guide ?? [])],
    missingPatterns,
    places,
    complete: missingPatterns.length === 0 && places.every((p) => p.state !== 'missing'),
  };
}
