// A note's version history (IMPLEMENTATION.md task 3.6, on ids since
// milestone I): every version the server stored of one note id, newest first,
// with each version's commit, time, author, message, content hash and the
// path the note had then; the name changes it went through; and the text of
// one past version, read from git. A rename is a name entry, never a
// version, so history needs no rename-following. Restoring a version is an
// ordinary save of its stored form (a new commit): history is never
// rewritten.
//
// Versions made before a brain was converted from version 1 were stored by
// path, as visible text: `v1-paths.json` (./convert.ts) says where each
// note's file was in those commits. Such a version has `format: 1`, and its
// text is restored by reading it back at the current names.

import { names } from '@somememos/core';
import type { BrainContext } from './brains.js';
import { V1_PATHS_FILE, type V1PathsFile } from './convert.js';
import { HttpError } from './errors.js';
import { noteFile } from './git-text.js';
import { NAMES_FILE, parseNamesFile, tableOfNamesFile } from './names-file.js';

export interface NoteVersion {
  readonly mutation: number;
  readonly commit: string;
  /** `storage.contentHash` of the version's text (the stored form; for `format` 1, the visible text), or null for the version that deleted it. */
  readonly hash: string | null;
  /** The note's path at that version; null when it was not placed then. */
  readonly path: string | null;
  /** 2: stored by id; 1: a version from before the brain's conversion to ids. */
  readonly format: 1 | 2;
  /** Author time (when the change was made), Unix seconds. */
  readonly time: number;
  /** The client that made the change. */
  readonly client: string;
  readonly message: string;
}

/** One name entry of the note: its create, renames, moves and delete. */
export interface NoteNameChange {
  readonly mutation: number;
  readonly op: names.NameOp;
  /** The note's path after it; null when it left the note unplaced. */
  readonly path: string | null;
  readonly time: number;
  readonly client: string;
}

export interface NoteHistory {
  readonly id: string;
  /** The note's current path; null when it is not placed. */
  readonly path: string | null;
  /** Newest first. */
  readonly versions: NoteVersion[];
  /** Newest first. */
  readonly names: NoteNameChange[];
}

/** The commit the request's view of the brain is at. */
async function headOf(ctx: BrainContext): Promise<string | null> {
  const rows = await ctx.query<{ git_head: string | null }>(
    'SELECT git_head FROM server_brains WHERE brain_id = $1',
    [ctx.brainId],
  );
  return ctx.readOnly ? (rows[0]?.git_head ?? null) : await ctx.repo.head();
}

/** The version 1 paths of the note's files, by commit (empty for a brain that never was version 1). */
async function v1PathsOf(ctx: BrainContext, id: string): Promise<Readonly<Record<string, string>>> {
  const head = await headOf(ctx);
  if (head === null) return {};
  const [text] = await ctx.repo.readAt([{ commit: head, path: V1_PATHS_FILE }]);
  if (text === undefined) return {};
  try {
    return (JSON.parse(text) as V1PathsFile).versions[id] ?? {};
  } catch {
    return {};
  }
}

/** The versions and name changes of note `id`, newest first, at most `limit` versions. */
export async function noteHistory(
  ctx: BrainContext,
  id: string,
  limit = 200,
): Promise<NoteHistory> {
  const rows = await ctx.query<{ mutation: string; hash: string | null; commit: string }>(
    `SELECT mutation, hash, commit FROM note_versions
     WHERE brain_id = $1 AND note = $2 ORDER BY mutation DESC LIMIT $3`,
    [ctx.brainId, id, limit],
  );
  // A folder accepted again after being excluded re-records its notes'
  // versions (./config-sync.ts): the same commit, shown once (the oldest).
  const seen = new Set<string>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const commit = (rows[i] as { commit: string }).commit;
    if (seen.has(commit)) rows.splice(i, 1);
    else seen.add(commit);
  }
  const { table, entries } = await ctx.names();
  const v1 = await v1PathsOf(ctx, id);
  const info = await ctx.repo.commitInfo(rows.map((r) => r.commit));
  const versions: NoteVersion[] = rows.map((r) => {
    const mutation = Number(r.mutation);
    const old = v1[r.commit];
    const c = info.get(r.commit);
    return {
      mutation,
      commit: r.commit,
      hash: r.hash,
      path: old ?? table.asOf(mutation).path(id),
      format: old !== undefined ? 1 : 2,
      time: c?.time ?? 0,
      client: c?.author ?? '',
      message: c?.message ?? '',
    };
  });
  const changes: NoteNameChange[] = entries
    .filter((e) => e.record.id === id && e.mutation !== null)
    .map((e) => ({
      mutation: e.mutation as number,
      op: e.record.op,
      path: table.asOf(e.mutation as number).path(id),
      time: e.time,
      client: e.client,
    }))
    .reverse();
  return { id, path: table.path(id), versions, names: changes };
}

export interface PastVersion {
  readonly id: string;
  readonly commit: string;
  readonly hash: string;
  /** 2: `stored` is the stored form; 1: a version 1 version, whose `textAtCommit` is its visible text and `stored` null. */
  readonly format: 1 | 2;
  /** The stored form (links by id), for a format 2 version; null for format 1. */
  readonly stored: string | null;
  /** The version as visible text at the current names (`namesRevision`), for comparing with the note now. */
  readonly text: string;
  /** The version as it read at its own commit (rendered with that commit's `names.json`). */
  readonly textAtCommit: string;
  /** The note's path at that commit, when it had one. */
  readonly path: string | null;
}

/**
 * The text of note `id` as `commit` stored it; 404 unless that commit made
 * a version of it. The caller has checked `commit` (`CommitIdSchema`).
 */
export async function pastVersion(
  ctx: BrainContext,
  id: string,
  commit: string,
): Promise<PastVersion> {
  const rows = await ctx.query<{ hash: string | null }>(
    `SELECT hash FROM note_versions WHERE brain_id = $1 AND note = $2 AND commit = $3`,
    [ctx.brainId, id, commit],
  );
  const hash = rows.find((r) => r.hash !== null)?.hash;
  const missing = () => new HttpError(404, 'not-found', 'no such version of that note');
  if (!hash) throw missing();
  const [stored, namesText] = await ctx.repo.readAt([
    { commit, path: noteFile(id) },
    { commit, path: NAMES_FILE },
  ]);
  if (stored !== undefined) {
    let then: names.NameView | null = null;
    if (namesText !== undefined) {
      try {
        then = tableOfNamesFile(parseNamesFile(namesText));
      } catch {
        then = null;
      }
    }
    return {
      id,
      commit,
      hash,
      format: 2,
      stored,
      text: await ctx.engine.render(stored),
      textAtCommit: then ? names.render(stored, then) : stored,
      path: then?.path(id) ?? null,
    };
  }
  const path = (await v1PathsOf(ctx, id))[commit];
  if (path === undefined) throw missing();
  const [text] = await ctx.repo.readAt([{ commit, path }]);
  if (text === undefined) throw missing();
  return { id, commit, hash, format: 1, stored: null, text, textAtCommit: text, path };
}
