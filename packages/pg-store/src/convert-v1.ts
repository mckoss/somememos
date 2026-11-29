// Converting one brain from log format 1 to 2, in place (PLAN.md section 4,
// "Migration" and "Upgrading"). Migration 6 changed the schema and marked
// every existing brain as format 1; the data needs core's `convertV1`, which
// SQL cannot run, so the host calls `convertBrainV1` for each such brain (the
// server, under the brain's lock, before it opens the brain's stores).
//
// One transaction: the brain row is locked first, so a concurrent conversion
// waits and then finds the brain converted; a failure changes nothing, so a
// retry starts over. Rewritten in place:
//
// - the log: every event keeps its id, time, client and mutation number with
//   its item mapped to a note id, in the same order; the rename records go;
//   the conversion's name entries follow. Seqs are renumbered 1, 2, … (no
//   reader keeps a cursor across a conversion: the fold cursor is derived and
//   reset). By default the name entries take mutation numbers from the
//   brain's counter, in order, so on the server they are accepted like every
//   other entry and each has its own number;
// - change records keep their seq and mutation, with notes by id
//   (`change_notes`) and `conflict_of`;
// - `note_versions_v1` (by path) becomes `note_versions` (by note id): see
//   `mapNoteVersions`;
// - `content_v1` (visible text by path) becomes `content` (stored form by id);
// - derived data is deleted (the index rebuilds), and the brain is marked
//   format 2. Its rows in the version 1 tables are deleted.

import { storage } from '@somememos/core';
import type pg from 'pg';
import { advanceMutationSeq } from './brains.js';
import { type Queryable, query, transaction } from './db.js';
import { insertChangeNotes, insertLogEntries } from './event-log.js';
import { DERIVED_TABLES, V1_TABLES } from './schema.js';

export interface ConvertBrainV1Options {
  /** The conversion time, Unix seconds (the time of the final name entries). */
  readonly now: number;
  /**
   * Every note path the brain holds now (`storage.ConvertV1Input.paths`).
   * Default: the brain's paths in `content_v1`. The server passes the paths
   * in its repository's working tree.
   */
  readonly paths?: readonly string[];
  /**
   * Visible text of current notes by path, to convert to the stored form.
   * Default: the texts in `content_v1`.
   */
  readonly texts?: ReadonlyMap<string, string>;
  /** Modification times of current paths. Default: those in `content_v1`. */
  readonly mtimes?: ReadonlyMap<string, number>;
  /** Links to keep as typed (`storage.ConvertV1Input.keepTarget`). */
  readonly keepTarget?: (target: string, sourcePath: string) => boolean;
  /**
   * Give the new name entries mutation numbers from the brain's counter, in
   * order, so they are accepted (as every entry on the server is). Default
   * true. False leaves them pending (unnumbered), for the host to number.
   */
  readonly stampNames?: boolean;
}

export type ConvertBrainV1Result =
  /** The brain was already in format 2: nothing was changed. */
  | { readonly converted: false }
  | (storage.ConvertV1Result & {
      readonly converted: true;
      /** The mutation numbers the name entries took (`first` … `last`), or null when none or not stamped. */
      readonly nameMutations: { readonly first: number; readonly last: number } | null;
      /** Rows written to `note_versions`. */
      readonly noteVersions: number;
      /** Rows written to `content`. */
      readonly texts: number;
    });

interface V1EventRow {
  seq: number;
  id: string;
  kind: string;
  item: string;
  time: number;
  client: string;
  target: string | null;
  mutation: number | null;
}

interface V1ChangeRow {
  seq: number;
  id: string;
  time: number;
  client: string;
  message: string | null;
  op: string | null;
}

interface V1VersionRow {
  mutation: number;
  path: string;
  hash: string | null;
  renamed_to: string | null;
  commit: string;
}

/** One `note_versions` row in format 2. */
export interface NoteVersionRow {
  readonly mutation: number;
  readonly note: storage.NoteId;
  readonly hash: string | null;
  readonly commit: string;
}

/**
 * Maps version 1 note versions (by path, a rename being a pair of rows with
 * one mutation: the old path with `renamed_to`, and the new path with its
 * hash) to note ids, newest first: the note at a path is the one the path
 * holds after that mutation, starting from where each path ends
 * (`idOf(path)`, the note a path's history lands on) and following renames
 * back. A rename is a name entry in format 2, never a version, so the old
 * path's row is dropped, and the new path's row too when its hash equals the
 * note's version before it.
 */
export function mapNoteVersions(
  rows: readonly V1VersionRow[],
  idOf: (path: string) => storage.NoteId,
): NoteVersionRow[] {
  const at = new Map<string, storage.NoteId>();
  const noteAt = (path: string): storage.NoteId => at.get(path) ?? idOf(path);
  const byMutation = new Map<number, V1VersionRow[]>();
  for (const r of rows) {
    let list = byMutation.get(r.mutation);
    if (!list) byMutation.set(r.mutation, (list = []));
    list.push(r);
  }
  const out: (NoteVersionRow & { renamed: boolean })[] = [];
  for (const m of [...byMutation.keys()].sort((a, b) => b - a)) {
    const group = byMutation.get(m) as V1VersionRow[];
    const moves = group.filter((r) => r.renamed_to !== null);
    const moved = new Set(moves.map((r) => r.renamed_to as string));
    for (const r of group) {
      if (r.renamed_to !== null) continue;
      out.push({
        mutation: m,
        note: noteAt(r.path),
        hash: r.hash,
        commit: r.commit,
        renamed: moved.has(r.path),
      });
    }
    // Before this mutation, the old path held the note the new path holds after it.
    const before = moves.map((r) => [r.path, noteAt(r.renamed_to as string)] as const);
    for (const r of moves) at.delete(r.renamed_to as string);
    for (const [path, id] of before) at.set(path, id);
  }
  out.reverse();
  const last = new Map<storage.NoteId, string | null>();
  const kept: NoteVersionRow[] = [];
  for (const v of out) {
    const previous = last.get(v.note);
    last.set(v.note, v.hash);
    if (v.renamed && previous !== undefined && previous === v.hash) continue;
    kept.push({ mutation: v.mutation, note: v.note, hash: v.hash, commit: v.commit });
  }
  return kept;
}

/**
 * Converts one brain from log format 1 to 2 in place, in one transaction on
 * `pool` (inside a caller's transaction when `pool` is one that turns
 * BEGIN into a savepoint, as the server's does). Idempotent: a brain already
 * in format 2 is left alone (`{ converted: false }`). Throws, changing
 * nothing, for a brain that does not exist or holds data format 1 cannot
 * have.
 */
export async function convertBrainV1(
  pool: pg.Pool,
  brainId: string,
  options: ConvertBrainV1Options,
): Promise<ConvertBrainV1Result> {
  return transaction(pool, (client) => convertLocked(client, brainId, options));
}

async function convertLocked(
  q: Queryable,
  brainId: string,
  options: ConvertBrainV1Options,
): Promise<ConvertBrainV1Result> {
  const { rows: brain } = await query<{ log_format: number }>(
    q,
    `SELECT log_format FROM brains WHERE brain_id = $1 FOR UPDATE`,
    [brainId],
  );
  if (!brain[0]) throw new RangeError(`no such brain: ${brainId}`);
  if (brain[0].log_format !== 1) return { converted: false };

  // -- Read the version 1 data
  const { rows: events } = await query<V1EventRow>(
    q,
    `SELECT seq, id, kind, item, time, client, target, mutation FROM events
     WHERE brain_id = $1 ORDER BY seq`,
    [brainId],
  );
  const log: storage.V1LogEntry[] = events.map((e) => {
    if (e.kind !== 'rename' && e.kind !== 'read' && e.kind !== 'edit' && e.kind !== 'mention') {
      throw new Error(`a format 1 brain cannot hold a log entry of kind ${e.kind} (${e.id})`);
    }
    return e.kind === 'rename'
      ? {
          id: e.id,
          kind: 'rename',
          item: e.item,
          to: e.target as string,
          time: e.time,
          client: e.client,
        }
      : { id: e.id, kind: e.kind, item: e.item, time: e.time, client: e.client };
  });
  const eventMutation = new Map(events.map((e) => [e.id, e.mutation]));

  const { rows: changeRows } = await query<V1ChangeRow>(
    q,
    `SELECT seq, id, time, client, message, op FROM changes WHERE brain_id = $1 ORDER BY seq`,
    [brainId],
  );
  const { rows: pathRows } = await query<{ change_seq: number; path: string }>(
    q,
    `SELECT change_seq, path FROM change_paths WHERE brain_id = $1 ORDER BY change_seq, path`,
    [brainId],
  );
  const pathsOf = new Map<number, string[]>();
  for (const r of pathRows) {
    let list = pathsOf.get(r.change_seq);
    if (!list) pathsOf.set(r.change_seq, (list = []));
    list.push(r.path);
  }
  const changes: storage.V1Change[] = changeRows.map((c) => ({
    id: c.id,
    time: c.time,
    client: c.client,
    message: c.message,
    op: c.op,
    paths: pathsOf.get(c.seq) ?? [],
  }));

  const { rows: content } = await query<{ path: string; text: string; mtime: number }>(
    q,
    `SELECT path, text, mtime FROM content_v1 WHERE brain_id = $1 ORDER BY path`,
    [brainId],
  );
  const { rows: dangling } = await query<{ key: string; display: string }>(
    q,
    `SELECT key, display FROM v1_dangling_names WHERE brain_id = $1`,
    [brainId],
  );
  const { rows: versions } = await query<V1VersionRow>(
    q,
    `SELECT mutation, path, hash, renamed_to, commit FROM note_versions_v1
     WHERE brain_id = $1 ORDER BY mutation, path`,
    [brainId],
  );

  // -- Convert
  const result = storage.convertV1({
    log,
    changes,
    paths: options.paths ?? content.map((c) => c.path),
    texts: options.texts ?? new Map(content.map((c) => [c.path, c.text])),
    mtimes: options.mtimes ?? new Map(content.map((c) => [c.path, c.mtime])),
    danglingNames: new Map(dangling.map((d) => [d.key, d.display])),
    now: options.now,
    ...(options.keepTarget ? { keepTarget: options.keepTarget } : {}),
  });
  // Only what is well formed is stored (any `now`: version 1 events were checked when logged).
  for (const e of [...result.events, ...result.names]) {
    storage.assertValidLogInput(e, Number.MAX_SAFE_INTEGER);
  }
  for (const c of result.changes) storage.assertValidChangeInput(c, Number.MAX_SAFE_INTEGER);

  // -- The log
  await query(q, `DELETE FROM events WHERE brain_id = $1`, [brainId]);
  await insertLogEntries(
    q,
    brainId,
    1,
    result.events,
    result.events.map((e) => eventMutation.get(e.id) ?? null),
  );
  let nameMutations: { first: number; last: number } | null = null;
  if (result.names.length > 0 && options.stampNames !== false) {
    const last = await advanceMutationSeq(q, brainId, result.names.length);
    nameMutations = { first: last - result.names.length + 1, last };
  }
  await insertLogEntries(
    q,
    brainId,
    result.events.length + 1,
    result.names,
    nameMutations ? result.names.map((_, i) => (nameMutations as { first: number }).first + i) : [],
  );
  await query(q, `UPDATE brains SET event_seq = $2 WHERE brain_id = $1`, [
    brainId,
    result.events.length + result.names.length,
  ]);

  // -- Change records, in place
  const seqs = changeRows.map((c) => c.seq);
  const conflicted = result.changes.flatMap((c, i) =>
    c.conflictOf ? [[seqs[i] as number, c.conflictOf] as const] : [],
  );
  if (conflicted.length > 0) {
    await query(
      q,
      `UPDATE changes c SET conflict_of = u.conflict_of
       FROM unnest($2::int8[], $3::text[]) AS u(seq, conflict_of)
       WHERE c.brain_id = $1 AND c.seq = u.seq`,
      [brainId, conflicted.map(([s]) => s), conflicted.map(([, id]) => id)],
    );
  }
  await insertChangeNotes(q, brainId, seqs, result.changes);

  // -- Note versions
  const mapped = mapNoteVersions(versions, (path) => result.ids[path] ?? result.idOf(path));
  if (mapped.length > 0) {
    await query(
      q,
      `INSERT INTO note_versions (brain_id, mutation, note, hash, commit)
       SELECT $1, u.* FROM unnest($2::int8[], $3::text[], $4::text[], $5::text[])
         AS u(mutation, note, hash, commit)
       ON CONFLICT DO NOTHING`,
      [
        brainId,
        mapped.map((v) => v.mutation),
        mapped.map((v) => v.note),
        mapped.map((v) => v.hash),
        mapped.map((v) => v.commit),
      ],
    );
  }

  // -- Text, for a brain that kept it in the database
  let texts = 0;
  for (const c of content) {
    const id = result.ids[c.path];
    const stored = id === undefined ? undefined : result.stored[id];
    if (id === undefined || stored === undefined) continue;
    await query(
      q,
      `INSERT INTO content (brain_id, note, text, size, mtime, hash) VALUES ($1, $2, $3, $4, $5, $6)`,
      [brainId, id, stored, storage.utf8Length(stored), c.mtime, await storage.contentHash(stored)],
    );
    texts++;
  }

  // -- What version 1 left, and the derived data
  for (const table of V1_TABLES) {
    await query(q, `DELETE FROM ${table} WHERE brain_id = $1`, [brainId]);
  }
  for (const table of DERIVED_TABLES) {
    await query(q, `DELETE FROM ${table} WHERE brain_id = $1`, [brainId]);
  }
  await query(
    q,
    `UPDATE index_state SET fold_cursor = 0, half_lives = NULL, burst_window = NULL
     WHERE brain_id = $1`,
    [brainId],
  );
  await query(q, `UPDATE brains SET log_format = 2 WHERE brain_id = $1`, [brainId]);

  return { ...result, converted: true, nameMutations, noteVersions: mapped.length, texts };
}
