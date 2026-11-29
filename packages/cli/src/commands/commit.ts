// `somememos commit [-m message] [paths…]`: record why the brain changed.
//
// Local mode (PLAN.md section 6): `engine.commit` runs the index pass, which
// logs the edits it finds, then writes one change record covering every
// changed path that no change record covers yet. The index pass keeps that
// list (durable meta, `indexer.uncommitted`), so a change already picked up
// by an earlier command's automatic pass still gets its message here.

import { markdown, names, type engine, type storage } from '@somememos/core';
import {
  GLOBAL_OPTIONS_HELP,
  brainOptions,
  emit,
  parseCommandArgs,
  plural,
  printError,
  unmatchedLines,
  warn,
  withSession,
} from '../brain/index.js';
import type { RemoteSession, Session } from '../brain/index.js';
import { EXIT_FAILURE, EXIT_OK, UsageError } from '../context.js';
import type { Context } from '../context.js';
import { type CommitOutcome, commitFolder } from '../remote/flow.js';
import type { IndexSummary } from '../indexer/index.js';
import type { Command } from './types.js';

const usage = `Usage: somememos commit [-m <message>] [paths…]

Record a change: run the index pass (logging the edits and links it finds),
then write one change record with the time, this client, the changed notes and
your message. The message says why; its first word may be an operation tag
(ingest, update, session, query, lint by default), e.g. "update fix dates".

Covers every note changed since the last change record, including changes an
earlier command's automatic index pass already found. Give paths (files or
folders, relative to the working directory) to commit only those; the rest
stay uncommitted. With nothing to commit it says so and exits 0.

A new .md file is picked up as a new note by itself, unless a note's file is
missing at the same time (it may have been renamed with another tool): then
both are only reported, and naming the new file here commits it as a new
note. Renames go through 'somememos mv'; deletes through 'somememos rm'.

A file at the path of a note whose text never reached this copy (its name
came through sync; a note over 2 MB stays on the device that has it) is
never committed: this copy never had the text it would replace. Commit warns
and leaves the file alone, and naming only such a file fails. When the
note's text arrives, the file is kept beside it as a conflict copy.

Names of notes and folders are lower-case words joined by hyphens
(sweet-basil.md). A new note or folder with another kind of name is still
committed, with a warning that says the name 'somememos mv' would accept.

In remote mode (a working folder; see 'somememos help setup') commit sends
the files you edited, and each new .md file, to the server as one change: one
change record with your message and one version in the server's history,
each file with the hash it had when you read it. If someone else changed any
of them meanwhile, nothing of the commit lands: the server's version of each
such file is saved beside it as <name>.server.md (yours is never touched),
and commit says to merge, delete the .server.md copy and commit again, which
sends the other files again too. The exit code is then 1.
Deleting a local file never deletes a note: use 'somememos rm'. New files in
excluded folders are never sent.

Options:
  -m, --message <text>  The reason for the change (repeat for more paragraphs)

${GLOBAL_OPTIONS_HELP}
  (commit always runs the index pass; --no-index is ignored)

Output: the change and its notes, one per line. With --json: {committed,
change: {id, time, client, message, op, notes, conflictOf, paths} | null,
remaining: [{id, path}], created: [{id, path}], refused: [{id, path}],
index}. notes are permanent
note ids; paths are their paths now.
In remote mode: {committed, saved: [{path, hash, created, change}],
unchanged, conflicts: [{path, serverCopy, instruction}], failed: [{path,
code, message}], skipped, remaining, heldBack}.

Examples:
  somememos commit -m "update clarify the watering schedule"
  somememos commit -m "ingest notes from the workshop" memos/workshop.md
  somememos commit --json
`;

export interface CommitRecord {
  committed: boolean;
  /** The change record, with its notes' ids (`notes`) and their paths now (`paths`, null for a note with no folder). */
  change: (Omit<storage.ChangeRecord, 'seq'> & { paths: (string | null)[] }) | null;
  /** Uncommitted notes left after this commit. */
  remaining: engine.NoteName[];
  /** Unknown files committed as new notes, with their new ids. */
  created: engine.NoteName[];
  index: IndexSummary | null;
}

function formatCommit(r: CommitRecord, show: (path: string) => string): string[] {
  if (!r.change) {
    return r.remaining.length > 0
      ? [
          `nothing to commit among the given paths; ${plural(r.remaining.length, 'other changed note')} not committed`,
        ]
      : ['nothing to commit: no changes since the last commit'];
  }
  const head = `committed ${plural(r.change.notes.length, 'note')}${r.change.op ? ` (${r.change.op})` : ''}${
    r.change.message ? `: ${r.change.message.split('\n')[0]}` : ' (no message)'
  }`;
  const created = new Set(r.created.map((c) => c.id));
  const listed = r.change.notes
    .map((id, i) => ({ id, path: r.change?.paths[i] ?? null }))
    .sort((a, b) => ((a.path ?? a.id) < (b.path ?? b.id) ? -1 : 1));
  const lines = [
    head,
    ...listed.map(
      ({ id, path }) =>
        `  ${path === null ? `(no longer in a folder) ${id}` : show(path)}${created.has(id) ? ' (new)' : ''}`,
    ),
  ];
  if (r.remaining.length > 0) {
    lines.push(`${plural(r.remaining.length, 'other changed note')} not committed`);
  }
  return lines;
}

/** At most this many warnings about names, then a count of the rest. */
const MAX_NAME_WARNINGS = 5;

/**
 * Warnings for new notes and folders whose names are not lower-case words
 * joined by hyphens (core's `names.isSlug`). They are committed all the same:
 * the rule is checked where names are made, never by refusing a commit.
 */
export function nameWarnings(
  made: readonly { kind: 'note' | 'folder'; path: string }[],
  show: (path: string) => string = (p) => p,
): string[] {
  const out: string[] = [];
  for (const { kind, path } of made) {
    const base = markdown.baseName(path);
    const name = kind === 'note' ? base.replace(/\.md$/i, '') : base;
    if (names.isSlug(name)) continue;
    const slug = names.slugify(name);
    const folder = markdown.dirName(path);
    const better =
      slug === ''
        ? null
        : `${folder === '' ? '' : `${folder}/`}${slug}${kind === 'note' ? '.md' : ''}`;
    out.push(
      `${show(path)}: the name of this new ${kind} is not lower-case words joined by hyphens; committed as it is${
        better ? ` (to rename it: somememos mv ${JSON.stringify(show(path))} ${show(better)})` : ''
      }`,
    );
  }
  if (out.length > MAX_NAME_WARNINGS) {
    const rest = out.length - MAX_NAME_WARNINGS;
    return [...out.slice(0, MAX_NAME_WARNINGS), `and ${plural(rest, 'other new name')} like these`];
  }
  return out;
}

/** The new notes and folders a local commit made: notes first committed now, folders made by its pass. */
async function madeByCommit(
  e: engine.Engine,
  change: storage.ChangeRecord | null,
  paths: readonly (string | null)[],
  foldersBefore: ReadonlySet<string>,
): Promise<{ kind: 'note' | 'folder'; path: string }[]> {
  const made: { kind: 'note' | 'folder'; path: string }[] = [];
  for (const f of await e.folders()) {
    if (!foldersBefore.has(f.id)) made.push({ kind: 'folder', path: f.path });
  }
  if (change) {
    for (const [i, id] of change.notes.entries()) {
      const path = paths[i] ?? null;
      if (path === null) continue;
      // New: this commit is the first change record that names it.
      const earlier = await e.log({ note: id, all: true, limit: 2 });
      if (earlier.length <= 1) made.push({ kind: 'note', path });
    }
  }
  return made;
}

export const commitCommand: Command = {
  name: 'commit',
  summary: 'Record a change with a message (runs the index pass)',
  usage,
  async run(args, ctx) {
    const { values, positionals, globals } = parseCommandArgs(
      args,
      { message: { type: 'string', short: 'm', multiple: true } },
      { allowPositionals: true },
    );
    if (globals.help) {
      ctx.stdout(usage);
      return EXIT_OK;
    }
    const message = (values.message ?? []).join('\n\n').trim() || null;

    // The engine's commit runs the index pass itself, under the same lock.
    const options = brainOptions(globals, { noIndex: false, autoIndex: false, remind: false });
    return withSession(ctx, options, async (brain) => {
      const filters = positionals.map((p) => {
        const path = brain.brainPath(p);
        if (path === null) throw new UsageError(`${p} is outside the brain`);
        return path;
      });
      if (brain.remote)
        return commitRemote(ctx, brain, brain.remote, message, filters, globals.json);
      const foldersBefore = new Set((await brain.engine.folders()).map((f) => f.id));
      const result: engine.CommitResult = await brain.engine.commit({ message, paths: filters });
      for (const w of result.index.warnings) warn(ctx, w);
      if (!globals.json) {
        const { missing, unknown } = result.index;
        for (const line of unmatchedLines(missing, unknown, brain.displayPath)) {
          printError(ctx, line);
        }
        for (const n of result.refused) {
          warn(
            ctx,
            `not committed: ${n.path === null ? n.id : brain.displayPath(n.path)} is a note whose text is not on this device (its name came through sync); this device never had the text your file would replace. The file stays as it is, and becomes a conflict copy when the note's text arrives; move it to another name to keep it as a note of its own`,
          );
        }
      }
      let change: CommitRecord['change'] = null;
      if (result.change) {
        const { seq: _seq, ...rest } = result.change;
        const view = (await brain.engine.log({ limit: 20, all: true })).find(
          (c) => c.id === result.change?.id,
        );
        change = { ...rest, paths: view ? [...view.paths] : rest.notes.map(() => null) };
      }
      const record: CommitRecord = { ...result, change };
      const made = await madeByCommit(
        brain.engine,
        result.change,
        change?.paths ?? [],
        foldersBefore,
      );
      for (const w of nameWarnings(made, brain.displayPath)) warn(ctx, w);
      emit(ctx, globals.json, record, (r) => formatCommit(r, (p) => p));
      return EXIT_OK;
    });
  },
};

function formatRemoteCommit(session: Session, r: CommitOutcome, message: string | null): string[] {
  const show = session.displayPath;
  const lines: string[] = [];
  if (r.saved.length > 0) {
    const op = r.saved[0]?.change?.op ?? null;
    lines.push(
      `committed ${plural(r.saved.length, 'note')}${op ? ` (${op})` : ''}${
        message ? `: ${message.split('\n')[0]}` : ' (no message)'
      }`,
    );
    for (const s of r.saved) lines.push(`  ${show(s.path)}${s.created ? ' (new)' : ''}`);
  } else if (r.conflicts.length === 0 && r.failed.length === 0) {
    lines.push(
      r.remaining.length > 0
        ? `nothing to commit among the given paths; ${plural(r.remaining.length, 'other changed note')} not committed`
        : 'nothing to commit: no edited or new files in the working folder',
    );
  }
  if (r.unchanged.length > 0) {
    lines.push(`${plural(r.unchanged.length, 'note')} already matched the server`);
  }
  if (r.skipped.length > 0) {
    lines.push(`not sent: ${plural(r.skipped.length, 'new file')} in excluded folders`);
  }
  if (r.heldBack.length > 0) {
    lines.push(
      `not committed: ${plural(r.heldBack.length, 'other note')} sent with a conflicting one; nothing of this commit landed, so commit again once the conflict is merged`,
    );
  }
  if (r.saved.length > 0 && r.remaining.length > 0) {
    lines.push(`${plural(r.remaining.length, 'other changed note')} not committed`);
  }
  return lines;
}

/** The folders the working folder's copy of the names holds, folded as the brain compares names. */
function remoteFolders(remote: RemoteSession): Set<string> {
  const table = remote.folder.names().table;
  const out = new Set<string>();
  for (const f of table.folders()) {
    const path = table.path(f.id);
    if (path !== null && path !== '') out.add(markdown.foldName(path));
  }
  return out;
}

async function commitRemote(
  ctx: Context,
  session: Session,
  remote: RemoteSession,
  message: string | null,
  filters: string[],
  json: boolean,
): Promise<number> {
  const before = remoteFolders(remote);
  const outcome = await commitFolder(remote, { message, filters, display: session.displayPath });
  const notes = outcome.saved
    .filter((s) => s.created)
    .map((s) => ({ kind: 'note' as const, path: s.path }));
  // The folders the server made for the new notes: those not in the names before.
  const folders: { kind: 'folder'; path: string }[] = [];
  const seen = new Set<string>();
  for (const n of notes) {
    let at = '';
    for (const part of markdown
      .dirName(n.path)
      .split('/')
      .filter((p) => p !== '')) {
      at = at === '' ? part : `${at}/${part}`;
      const key = markdown.foldName(at);
      if (before.has(key) || seen.has(key)) continue;
      seen.add(key);
      folders.push({ kind: 'folder', path: at });
    }
  }
  folders.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const w of nameWarnings([...folders, ...notes], session.displayPath)) warn(ctx, w);
  emit(ctx, json, outcome, (r) => formatRemoteCommit(session, r, message));
  if (!json) {
    const { missing, unknown } = outcome.undecided;
    for (const line of unmatchedLines(
      missing.map((path) => ({ path })),
      unknown,
      session.displayPath,
    )) {
      printError(ctx, line);
    }
  }
  for (const c of outcome.conflicts) printError(ctx, c.instruction, 'somememos commit');
  for (const f of outcome.failed) {
    printError(
      ctx,
      `${session.displayPath(f.path)}: not committed: ${f.message}`,
      'somememos commit',
    );
  }
  return outcome.conflicts.length > 0 || outcome.failed.length > 0 ? EXIT_FAILURE : EXIT_OK;
}
