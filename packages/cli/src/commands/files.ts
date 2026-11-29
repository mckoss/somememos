// `somememos mv`, `somememos rm` and `somememos ln`: explicit renames,
// moves, deletes and links (PLAN.md section 4, "Identity"). Renames and moves
// happen only through somememos: they write name records and nothing else,
// so no note gets a new version, and links to a moved note or folder are
// respelled in the working files (files with uncommitted edits included).
// In local mode they go through the engine on the brain's folder; in remote
// mode the server does them and the working folder follows.

import { mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { engine, markdown, names } from '@somememos/core';
import {
  type Brain,
  CommandError,
  GLOBAL_OPTIONS_HELP,
  brainOptions,
  emit,
  isDirectory,
  parseCommandArgs,
  plural,
  warn,
  withSession,
} from '../brain/index.js';
import type { Session } from '../brain/index.js';
import type { Context } from '../context.js';
import { EXIT_OK, UsageError } from '../context.js';
import { existsAny, insideBrain } from '../indexer/index.js';
import { remoteLink, remoteMove, remoteRemove } from '../remote/ops.js';
import type { Command } from './types.js';

const rmUsage = `Usage: somememos rm <path> [-m <message>]

Delete a note, a link or an empty folder, recording a change with your
message.

- A note: its file is deleted. The note keeps its id: links to it now point
  at a note not written yet, and its history stays ('somememos log <path>'
  no longer finds it by path, but the change log keeps it).
- A link (another name for a note, made with 'somememos ln'): only the link
  goes; its note is unchanged.
- An empty folder.

If you already deleted a note's file with another tool, somememos reports it
as missing until you run this (or 'somememos mv', if you renamed it).

In remote mode the server deletes it (it stays in the server's version
history: see 'somememos history'), and the working folder's copy is removed
too. A working-folder copy with uncommitted edits is refused: commit or
discard the edits first. Deleting a file with ordinary tools deletes nothing
on the server.

Options:
  -m, --message <text>  The reason, for the change log

${GLOBAL_OPTIONS_HELP}

Output: "deleted <path>". With --json: {status, id, path, change} (a link:
{status: "unlinked", link, change}; a folder: {status: "deleted", id, path}).

Examples:
  somememos rm memos/old-draft.md -m "lint remove a duplicate"
  somememos rm CLAUDE.md
`;

const mvUsage = `Usage: somememos mv <from> <to> [-m <message>]

Rename or move a note, a link, or a whole folder, recording one change with
your message. Nothing about the note's text changes: it keeps its id, its
history and its scores. Every [[link]] that names it (or a note inside the
folder) is respelled in the working files so it still finds it, including
files with uncommitted edits; that is not an edit and logs nothing.

- <from> ending in .md is a note (or a link); anything else is a folder.
- <to> is the new path. When <to> is an existing folder (or ends with /),
  <from> moves into it under its own name.
- Moving a folder moves it on disk, with everything in it (other files
  too), creates missing folders, and rewrites folder role patterns in
  .somememos/config.json that name it (memos/ becomes notes/).
- A new name is lower-case words joined by hyphens (sweet-basil.md, or
  AGENTS.md, CLAUDE.md, GEMINI.md, SKILL.md and README.md as they are). A
  move that keeps the name keeps any name, so notes named before this rule
  can still move. A folder the move makes on the way follows the rule too;
  folders that exist are never checked.
- If you already renamed the file with another tool, somememos reports the
  old path as missing and the new one as new; run mv with both to say it was
  a rename.

In remote mode the server renames it, and the working folder's copy moves
too. A copy with uncommitted edits is refused: commit them first.

Options:
  -m, --message <text>  The reason, for the change log

${GLOBAL_OPTIONS_HELP}

Output: "moved <from> -> <to>", then what else changed. With --json:
{status, id, object, from, to, namesRevision, rolePatterns, change,
respelled: {rewritten, moved, kept, blocked}}.

Examples:
  somememos mv memos/tea.md memos/compost-tea.md -m "update clearer name"
  somememos mv memos/tea.md archive/
  somememos mv wiki memos -m "update one folder for lasting notes"
`;

const lnUsage = `Usage: somememos ln <note> <new name> [-m <message>]
       somememos ln --retarget <link> <note> [-m <message>]

Give a note another name: a link at <new name> that leads to <note>. Both
names are one note, with one text, one history and one score, so they can
never drift apart (for example AGENTS.md and CLAUDE.md). Reading, editing
and committing through either name acts on the note. A [[link]] typed with
the link's name finds the note.

In a plain folder the link is a relative symbolic link to the note's file,
kept correct when either one moves. Where the file system cannot make
symbolic links, it is a copy of the note's file that somememos keeps in step
(and says so). A symbolic link to a note that you make yourself (ln -s)
becomes a link the same way.

Renaming or moving the link or the note never breaks the other. Deleting the
link ('somememos rm <link>') leaves the note. Deleting the note leaves a
broken link, which 'somememos status' lists until you retarget or delete it.

Options:
  --retarget            Point an existing link at another note
  -m, --message <text>  The reason, for the change log

${GLOBAL_OPTIONS_HELP}

Output: "linked <new name> -> <note>". With --json: {status, link: {id, path,
target, targetPath, broken}, namesRevision, change}.

Examples:
  somememos ln AGENTS.md CLAUDE.md
  somememos ln --retarget CLAUDE.md guides/AGENTS.md
`;

function messageOf(values: { message?: string[] }): string | null {
  return (values.message ?? []).join('\n\n').trim() || null;
}

/** A path typed by the user as a brain-relative path (or brain-relative when outside, for remote mode set by the environment). */
export function typedPath(session: Session, given: string): string {
  let path = session.brainPath(given);
  if (path === null && !isAbsolute(given)) path = markdown.normalizePath(given);
  if (path === null || path === '') throw new UsageError(`${given} is outside the brain`);
  return path.replace(/\/+$/, '');
}

const isNotePath = (path: string) => markdown.isMarkdownPath(path);

/**
 * Why `to` can't be the new path of `from`: its name changes and is not
 * lower-case words joined by hyphens (core's `names.isSlug`), or a folder
 * the move would make on the way there is not. Folders that exist
 * (`folders`, compared as the brain compares names) are never checked, nor
 * is a name the move keeps, whatever it is. The message shows the path
 * that would be accepted.
 */
export function newNameProblem(
  from: string,
  to: string,
  folders: readonly string[] = [],
): string | null {
  const note = isNotePath(to);
  const nameOf = (p: string) => {
    const base = markdown.baseName(p);
    return note ? base.replace(/\.md$/i, '') : base;
  };
  const existing = new Set(folders.map((f) => markdown.foldName(f)));
  // The folders on the way: each one the move would make must follow the rule.
  const parts = markdown.dirName(to) === '' ? [] : markdown.dirName(to).split('/');
  const fixed: string[] = [];
  let bad: string | null = null;
  let at = '';
  for (const part of parts) {
    at = at === '' ? part : `${at}/${part}`;
    if (existing.has(markdown.foldName(at)) || names.isSlug(part)) {
      fixed.push(part);
      continue;
    }
    bad ??= part;
    fixed.push(names.slugify(part));
  }
  const name = nameOf(to);
  const nameBad = name !== nameOf(from) && !names.isSlug(name);
  if (bad === null && !nameBad) return null;
  const slug = nameBad ? names.slugify(name) : name;
  const rule =
    bad !== null
      ? `the new folder "${bad}" is not lower-case words joined by hyphens`
      : `the new name "${name}" is not lower-case words joined by hyphens`;
  if (slug === '' || fixed.some((f) => f === '')) {
    return `${rule}; give a name with letters or digits`;
  }
  const accepted = `${fixed.length === 0 ? '' : `${fixed.join('/')}/`}${slug}${note ? '.md' : ''}`;
  return `${rule}; use ${accepted}`;
}

/**
 * The destination of a move or link: `to` itself, or `to/<name of from>`
 * when `to` names a folder (it ends with `/`, the brain has such a folder,
 * or one is on disk).
 */
async function destination(
  session: Session,
  from: string,
  given: string,
  folders: () => Promise<readonly string[]>,
): Promise<string> {
  const to = typedPath(session, given);
  const intoFolder =
    /[/\\]$/.test(given) ||
    (!isNotePath(to) && (await folders()).includes(to)) ||
    (!isNotePath(to) && isNotePath(from) && isDirectory(join(session.root, to)));
  return intoFolder ? `${to}/${markdown.baseName(from)}` : to;
}

/** The brain's folders: the engine's, or in remote mode the working folder's copy of the names. */
async function folderPaths(session: Session): Promise<string[]> {
  if (session.remote) {
    const table = session.remote.folder.names().table;
    return table
      .folders()
      .map((f) => table.path(f.id))
      .filter((p): p is string => p !== null);
  }
  return (await session.engine.folders()).map((f) => f.path);
}

export const rmCommand: Command = {
  name: 'rm',
  summary: 'Delete a note, a link or an empty folder, with a message',
  usage: rmUsage,
  async run(args, ctx) {
    const { values, positionals, globals } = parseCommandArgs(
      args,
      { message: { type: 'string', short: 'm', multiple: true } },
      { allowPositionals: true },
    );
    if (globals.help) {
      ctx.stdout(rmUsage);
      return EXIT_OK;
    }
    if (positionals.length !== 1) throw new UsageError('give exactly one path');
    const message = messageOf(values);
    return withSession(ctx, brainOptions(globals, { reportUnmatched: false }), async (session) => {
      const path = typedPath(session, positionals[0] as string);
      if (session.remote) {
        const record = await remoteRemove(session, session.remote, path, message);
        emit(ctx, globals.json, record, (r) => `deleted ${session.displayPath(r.path)}`);
        return EXIT_OK;
      }
      const brain = session.local as Brain;
      const opts = message ? { message } : {};
      const link = (await brain.engine.links()).find((l) => l.path === path);
      if (link) {
        const result = await brain.engine.deleteLink(link.id, opts);
        emit(ctx, globals.json, result, (r) =>
          r.link.targetPath === null
            ? `removed the link ${session.displayPath(r.link.path)}`
            : `removed the link ${session.displayPath(r.link.path)}; its note ${session.displayPath(r.link.targetPath)} is unchanged`,
        );
        return EXIT_OK;
      }
      if (!isNotePath(path)) {
        const folder = (await brain.engine.folders()).find((f) => f.path === path);
        if (!folder)
          throw new CommandError(`no note, link or folder at ${session.displayPath(path)}`);
        const result = await brain.engine.deleteFolder(folder.id, opts);
        removeEmptyDirs(brain.root, path);
        emit(
          ctx,
          globals.json,
          { status: 'deleted', ...result },
          (r) => `deleted the folder ${session.displayPath(r.path)}`,
        );
        return EXIT_OK;
      }
      const result = await brain.engine.deleteNote(path, opts);
      const { index: _index, ...record } = result;
      emit(ctx, globals.json, record, (r) => `deleted ${session.displayPath(r.path)}`);
      return EXIT_OK;
    });
  },
};

/** Moves what is left in a moved folder on disk (attachments, excluded files, empty folders) after the notes, then removes the old folders. */
function sweepFolder(ctx: Context, root: string, from: string, to: string): void {
  const source = insideBrain(root, from);
  if (!isDirectory(source)) return;
  const target = insideBrain(root, to);
  const visit = (src: string, dst: string, rel: string) => {
    for (const name of readdirSync(src)) {
      const s = join(src, name);
      const d = join(dst, name);
      if (isDirectory(s) && existsAny(d) && isDirectory(d)) {
        visit(s, d, `${rel}/${name}`);
        continue;
      }
      if (existsAny(d)) {
        warn(
          ctx,
          `${rel}/${name} stays where it is: ${to}${rel.slice(from.length)}/${name} already exists`,
        );
        continue;
      }
      renameSync(s, d);
    }
  };
  if (!existsAny(target)) {
    mkdirSync(dirname(target), { recursive: true });
    renameSync(source, target);
  } else visit(source, target, from);
  removeEmptyDirs(root, from);
}

/** Removes `path` and the folders inside it when they hold nothing. */
function removeEmptyDirs(root: string, path: string): void {
  const full = insideBrain(root, path);
  const prune = (dir: string): boolean => {
    if (!isDirectory(dir)) return false;
    let empty = true;
    for (const name of readdirSync(dir)) {
      if (!prune(join(dir, name))) empty = false;
    }
    if (empty) rmdirSync(dir);
    return empty;
  };
  prune(full);
}

function formatMove(session: Session, r: Omit<engine.MoveResult, 'index'>): string[] {
  const show = session.displayPath;
  const kind = r.object === 'folder' ? 'folder ' : r.object === 'link' ? 'link ' : '';
  const lines = [`moved ${kind}${show(r.from)} -> ${show(r.to)}`];
  if (r.object === 'folder') lines.push(`  ${plural(r.change.notes.length, 'note')} inside`);
  const respelled = r.respelled;
  if (respelled && respelled.rewritten.length > 0) {
    lines.push(`  respelled links in ${plural(respelled.rewritten.length, 'file')} (not an edit)`);
  }
  for (const p of r.rolePatterns) lines.push(`  role pattern ${p.from} is now ${p.to}`);
  for (const b of respelled?.blocked ?? []) {
    lines.push(
      `  ${show(b.from)} stayed where it is: ${show(b.to)} is in the way; move it away, then run somememos index`,
    );
  }
  return lines;
}

export const mvCommand: Command = {
  name: 'mv',
  summary: 'Rename or move a note, link or folder, with a message',
  usage: mvUsage,
  async run(args, ctx) {
    const { values, positionals, globals } = parseCommandArgs(
      args,
      { message: { type: 'string', short: 'm', multiple: true } },
      { allowPositionals: true },
    );
    if (globals.help) {
      ctx.stdout(mvUsage);
      return EXIT_OK;
    }
    if (positionals.length !== 2) throw new UsageError('give the path to move and its new path');
    const message = messageOf(values);
    return withSession(ctx, brainOptions(globals, { reportUnmatched: false }), async (session) => {
      const from = typedPath(session, positionals[0] as string);
      const folders = () => folderPaths(session);
      const to = await destination(session, from, positionals[1] as string, folders);
      if (isNotePath(from) !== isNotePath(to)) {
        throw new UsageError(
          isNotePath(from)
            ? `give the new name with .md (${to}.md), or an existing folder to move it into`
            : `a folder's new path cannot end in .md`,
        );
      }
      const problem = newNameProblem(from, to, await folders());
      if (problem !== null) throw new UsageError(problem);
      if (session.remote) {
        const record = await remoteMove(session, session.remote, from, to, message);
        emit(ctx, globals.json, record, (r) => formatMove(session, r));
        return EXIT_OK;
      }
      const brain = session.local as Brain;
      if (
        isNotePath(to) &&
        existsAny(insideBrain(brain.root, to)) &&
        existsAny(insideBrain(brain.root, from))
      ) {
        throw new CommandError(
          `${session.displayPath(to)} already exists; move it away first (or, if it is the same note renamed with another tool, delete one copy)`,
        );
      }
      let result: engine.MoveResult;
      try {
        result = await brain.engine.move(from, to, message ? { message } : {});
      } catch (error) {
        if (engine.isEngineError(error) && error.code === 'not-found') {
          throw new CommandError(
            `nothing at ${session.displayPath(from)} (give a note, a link or a folder that somememos knows; 'somememos status' lists them)`,
          );
        }
        throw error;
      }
      if (result.object === 'folder') {
        await brain.syncLinkFiles();
        sweepFolder(ctx, brain.root, result.from, result.to);
      }
      const { index: _index, ...record } = result;
      emit(ctx, globals.json, record, (r) => formatMove(session, r));
      return EXIT_OK;
    });
  },
};

export const lnCommand: Command = {
  name: 'ln',
  summary: 'Give a note another name (a link), or retarget a link',
  usage: lnUsage,
  async run(args, ctx) {
    const { values, positionals, globals } = parseCommandArgs(
      args,
      {
        message: { type: 'string', short: 'm', multiple: true },
        retarget: { type: 'boolean' },
      },
      { allowPositionals: true },
    );
    if (globals.help) {
      ctx.stdout(lnUsage);
      return EXIT_OK;
    }
    if (positionals.length !== 2) {
      throw new UsageError(
        values.retarget
          ? 'give the link and the note it should lead to'
          : 'give the note and its new name',
      );
    }
    const message = messageOf(values);
    const opts = message ? { message } : {};
    return withSession(ctx, brainOptions(globals), async (session) => {
      if (values.retarget) {
        const link = typedPath(session, positionals[0] as string);
        const note = typedPath(session, positionals[1] as string);
        const result = session.remote
          ? await remoteLink(session, session.remote, { retarget: link, note, message })
          : await session.engine.retargetLink(link, note, opts);
        emit(
          ctx,
          globals.json,
          result,
          (r) =>
            `${session.displayPath(r.link.path)} now leads to ${session.displayPath(r.link.targetPath ?? note)}`,
        );
        return EXIT_OK;
      }
      const note = typedPath(session, positionals[0] as string);
      if (!isNotePath(note)) throw new UsageError(`${note} is not a note (a note ends in .md)`);
      const folders = () => folderPaths(session);
      const at = await destination(session, note, positionals[1] as string, folders);
      if (!isNotePath(at)) throw new UsageError(`give the new name with .md (${at}.md)`);
      if (session.remote) {
        const result = await remoteLink(session, session.remote, { note, at, message });
        emit(
          ctx,
          globals.json,
          result,
          (r) => `linked ${session.displayPath(r.link.path)} -> ${session.displayPath(note)}`,
        );
        return EXIT_OK;
      }
      const brain = session.local as Brain;
      if (existsAny(insideBrain(brain.root, at))) {
        throw new CommandError(`${session.displayPath(at)} already exists; move it away first`);
      }
      const result = await brain.engine.createLink(note, at, opts);
      const files = await brain.syncLinkFiles();
      const copy = files.copies.includes(result.link.path);
      emit(ctx, globals.json, { ...result, file: copy ? 'copy' : 'symlink' }, (r) => [
        `linked ${session.displayPath(r.link.path)} -> ${session.displayPath(r.link.targetPath ?? note)}${copy ? ' (a copy kept in step)' : ''}`,
      ]);
      return EXIT_OK;
    });
  },
};
