// `somememos tree [folder]`: the second brain as an indented outline
// (PLAN.md section 6, "Browse"; IMPLEMENTATION.md B.4). One engine call
// (`Engine.tree`) in local and remote mode; listing logs nothing.

import { isAbsolute } from 'node:path';
import { type engine, markdown } from '@somememos/core';
import {
  GLOBAL_OPTIONS_HELP,
  brainOptions,
  emit,
  parseCommandArgs,
  plural,
  withSession,
} from '../brain/index.js';
import type { Session } from '../brain/index.js';
import { EXIT_OK, UsageError } from '../context.js';
import type { Command } from './types.js';

const usage = `Usage: somememos tree [folder] [--depth N] [--folders] [--empty]

Print the second brain as an outline: every folder with what it is for (its
role: memo, dated, source, blog, guide) and how many notes it holds, the
notes in it with their titles, and second names (made with 'somememos ln')
marked as such. Excluded folders are never shown. Listing logs nothing.

[folder] starts the outline there (a path, or a folder id); default: the
whole second brain.

Options:
  -d, --depth <N>  Show N levels below the start (1: only what is directly
                   inside it); deeper folders still show their counts
  --folders        Folders only, no notes or second names
  --empty          Also show folders that hold nothing (hidden by default)

${GLOBAL_OPTIONS_HELP}

Output: one line per entry, indented two spaces per level, folders first,
then notes and second names by name:
  <folder>/  <role>  <N> notes [(<M> here)]
  <note>.md  [<role>]  <title>  [(text not on this device)]
  <name>.md -> <path of its note>  (second name)
(here: notes directly inside, when some are deeper; "text not on this
device": its name came through sync but its text did not, as for a note
over 2 MB, which stays on the device that has it). A note's role is shown
only when it differs from its folder's; its title only when it differs from
its file name other than by case. With --json: {namesRevision, root}, where
a folder is {kind: "folder", id, name, path, role, notes, total, folders,
entries}, a note {kind: "note", id, name, path, role, title, absent?} and a second
name {kind: "link", id, name, path, target, targetPath, broken, title, role};
entries is null below the depth limit; --folders leaves notes and second
names out of it too.

Examples:
  somememos tree
  somememos tree memos --depth 1
  somememos tree --folders
  somememos tree --json
`;

/** The brain-relative folder the user typed, a folder id as it is, or '' for the root. */
function startFolder(session: Session, given: string | undefined): string | undefined {
  if (given === undefined) return undefined;
  if (/^f_[0-9a-z]+$/.test(given)) return given;
  let path = session.brainPath(given);
  if (path === null && !isAbsolute(given)) path = markdown.normalizePath(given);
  if (path === null) throw new UsageError(`${given} is outside the second brain`);
  return path.replace(/\/+$/, '');
}

/** True when a folder holds nothing to show: no notes and no second names, at any depth shown. */
function isEmpty(folder: engine.TreeFolder): boolean {
  if (folder.total > 0) return false;
  return (folder.entries ?? []).every((e) => e.kind === 'folder' && isEmpty(e));
}

/** The outline with what the options leave out removed. */
export function filterTree(
  folder: engine.TreeFolder,
  options: { readonly folders: boolean; readonly empty: boolean },
): engine.TreeFolder {
  if (folder.entries === null) return folder;
  const entries: engine.TreeEntry[] = [];
  for (const e of folder.entries) {
    if (e.kind !== 'folder') {
      if (!options.folders) entries.push(e);
    } else if (options.empty || !isEmpty(e)) {
      entries.push(filterTree(e, options));
    }
  }
  return { ...folder, entries };
}

const counts = (f: engine.TreeFolder): string => {
  const all = plural(f.total, 'note');
  return f.notes === f.total || f.notes === 0 ? all : `${all} (${f.notes} here)`;
};

/** The outline as indented lines. */
export function formatTree(view: engine.TreeView): string[] {
  const lines: string[] = [];
  const root = view.root;
  const role = (r: string | null) => r ?? 'no role';
  lines.push(
    root.path === ''
      ? `second brain  ${counts(root)}`
      : `${root.path}/  ${role(root.role)}  ${counts(root)}`,
  );
  const walk = (folder: engine.TreeFolder, indent: string) => {
    for (const e of folder.entries ?? []) {
      if (e.kind === 'folder') {
        lines.push(`${indent}${e.name}/  ${role(e.role)}  ${counts(e)}`);
        walk(e, `${indent}  `);
      } else if (e.kind === 'note') {
        const parts = [`${indent}${e.name}`];
        if (e.role !== folder.role) parts.push(role(e.role));
        if (
          e.title !== '' &&
          markdown.foldName(e.title) !== markdown.foldName(markdown.stripMd(e.name))
        ) {
          parts.push(e.title.replace(/\s+/g, ' '));
        }
        if (e.absent) parts.push('(text not on this device)');
        lines.push(parts.join('  '));
      } else {
        lines.push(
          e.broken
            ? `${indent}${e.name} -> (no note: the second name is broken)  (second name)`
            : `${indent}${e.name} -> ${e.targetPath as string}  (second name)`,
        );
      }
    }
  };
  walk(root, '  ');
  return lines;
}

export const treeCommand: Command = {
  name: 'tree',
  summary: 'Print the second brain as an outline: folders, roles, counts, notes',
  usage,
  async run(args, ctx) {
    const { values, positionals, globals } = parseCommandArgs(
      args,
      {
        depth: { type: 'string', short: 'd' },
        folders: { type: 'boolean' },
        empty: { type: 'boolean' },
      },
      { allowPositionals: true },
    );
    if (globals.help) {
      ctx.stdout(usage);
      return EXIT_OK;
    }
    if (positionals.length > 1) throw new UsageError('expected at most one folder');
    let depth: number | undefined;
    if (values.depth !== undefined) {
      depth = /^[0-9]+$/.test(values.depth) ? Number(values.depth) : Number.NaN;
      if (!Number.isSafeInteger(depth)) {
        throw new UsageError(`--depth must be a whole number (0 or more), not '${values.depth}'`);
      }
    }
    const options = { folders: values.folders === true, empty: values.empty === true };
    return withSession(ctx, brainOptions(globals), async (session) => {
      const folder = startFolder(session, positionals[0]);
      const view = await session.engine.tree({
        ...(folder !== undefined ? { folder } : {}),
        ...(depth !== undefined ? { depth } : {}),
      });
      const shown: engine.TreeView = {
        ...view,
        root: filterTree(view.root, { ...options, empty: options.empty || globals.json }),
      };
      emit(ctx, globals.json, shown, formatTree);
      return EXIT_OK;
    });
  },
};
