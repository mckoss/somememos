// The event log (events and name entries), change records, the
// names-revision history and durable meta of one brain.
//
// Sequence numbers. A brain's `seq` is 1, 2, 3, … with no gaps, and a reader
// at cursor N never misses an entry that commits later with seq <= N. An
// append takes the brain's row in `brains` FOR UPDATE first, assigns the next
// numbers from its `event_seq` counter, inserts, bumps the counter and
// commits; the row lock is held until the commit. A second appender to the
// same brain waits on that lock, then reads the committed counter, so its
// numbers are all higher and it commits after the first: seqs become visible
// in order. (A Postgres sequence or identity column would not do: numbers are
// taken at insert time, and a transaction holding a lower one can commit
// after one holding a higher one, which a cursor reader would skip past.)
// Appends to different brains never wait for each other. Duplicate ids are
// checked under the same lock, so the check is exact. The lock is FOR NO KEY
// UPDATE, which does not conflict with the KEY SHARE locks that inserting a
// row referencing `brains` takes: a pending index transaction (which has
// inserted notes or sections) must not block an append made while it runs.
//
// Name entries. A name entry is a row of kind 'name' whose `item` is the
// named object's id and whose record fields have columns of their own. Its
// state is derived from two columns, never stored: rejected when `reason` is
// set, accepted when `mutation` is (the server's number), pending otherwise.
// The server numbers every row it stores (`mutation IS NULL`), so on the
// server every name entry is accepted, as the plan says.

import type { names } from '@somememos/core';
import { storage, timescore } from '@somememos/core';
import { type BrainDb, type Queryable, query } from './db.js';

type LogEntry = storage.LogEntry;
type NameRecord = storage.NameRecord;

/** A row of `events`, as `COLUMNS` selects it. */
interface EventRow {
  seq: number;
  id: string;
  kind: string;
  item: string;
  time: number;
  client: string;
  mutation: number | null;
  name_op: string | null;
  object: string | null;
  parent: string | null;
  name: string | null;
  link_target: string | null;
  merged_into: string | null;
  reason: string | null;
}

const COLUMNS =
  'seq, id, kind, item, time, client, mutation, name_op, object, parent, name, link_target, merged_into, reason';

/** A name entry's record from its row: `target` and `into` only when set, as records carry them. */
function recordOf(row: EventRow): NameRecord {
  const record: NameRecord = {
    op: row.name_op as names.NameOp,
    id: row.item,
    object: row.object as names.ObjectKind,
    parent: row.parent,
    name: row.name,
  };
  if (row.link_target !== null) record.target = row.link_target;
  if (row.merged_into !== null) record.into = row.merged_into;
  return record;
}

function toName(row: EventRow): storage.StoredName {
  const state: storage.NameState =
    row.reason !== null ? 'rejected' : row.mutation === null ? 'pending' : 'accepted';
  return {
    seq: row.seq,
    id: row.id,
    kind: 'name',
    record: recordOf(row),
    time: row.time,
    client: row.client,
    state,
    mutation: state === 'accepted' ? row.mutation : null,
    reason: state === 'rejected' ? (row.reason as storage.RejectReason) : null,
  };
}

function toEntry(row: EventRow): LogEntry {
  if (row.kind === 'name') return toName(row);
  return {
    seq: row.seq,
    id: row.id,
    kind: row.kind as timescore.EventKind,
    item: row.item,
    time: row.time,
    client: row.client,
  };
}

/** A record's columns after `item`: name_op, object, parent, name, link_target, merged_into. */
function recordColumns(record: NameRecord): (string | null)[] {
  return [
    record.op,
    record.object,
    record.parent,
    record.name,
    record.target ?? null,
    record.into ?? null,
  ];
}

/** `limit` as SQL: NULL is no limit. */
function sqlLimit(limit: number | undefined): number | null {
  return limit === undefined ? null : Math.max(0, Math.floor(limit));
}

/** Locks the brain's row and returns its counters. */
export async function lockBrain(
  q: Queryable,
  brainId: string,
): Promise<{ event_seq: number; change_seq: number; names_head: number }> {
  const { rows } = await query<{ event_seq: number; change_seq: number; names_head: number }>(
    q,
    `SELECT event_seq, change_seq, names_head FROM brains WHERE brain_id = $1 FOR NO KEY UPDATE`,
    [brainId],
  );
  if (!rows[0]) throw new Error(`no such brain: ${brainId}`);
  return rows[0];
}

/** The ids of `entries` not yet seen, first copy of each, in order. */
function firstCopies<T extends { readonly id: string }>(entries: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const e of entries) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out;
}

async function existingIds(
  q: Queryable,
  table: 'events' | 'changes',
  brainId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const { rows } = await query<{ id: string }>(
    q,
    `SELECT id FROM ${table} WHERE brain_id = $1 AND id = ANY($2::text[])`,
    [brainId, ids],
  );
  return new Set(rows.map((r) => r.id));
}

type Cell = string | number | null;

/**
 * Inserts log entries (validated, none stored yet) at seqs `firstSeq`, … .
 * A name entry's mutation is its own `NameInput.mutation`, else
 * `mutations[i]`; an event's is `mutations[i]` (the conversion keeps the
 * server's numbers), else NULL.
 */
export async function insertLogEntries(
  q: Queryable,
  brainId: string,
  firstSeq: number,
  entries: readonly storage.LogInput[],
  mutations?: readonly (number | null)[],
): Promise<void> {
  if (entries.length === 0) return;
  const cols: Cell[][] = Array.from({ length: 13 }, () => []);
  entries.forEach((e, i) => {
    const given = mutations?.[i] ?? null;
    const row: Cell[] =
      e.kind === 'name'
        ? [
            firstSeq + i,
            e.id,
            'name',
            e.record.id,
            e.time,
            e.client,
            e.mutation ?? given,
            ...recordColumns(e.record),
          ]
        : [firstSeq + i, e.id, e.kind, e.item, e.time, e.client, given];
    while (row.length < 13) row.push(null);
    row.forEach((v, c) => (cols[c] as Cell[]).push(v));
  });
  await query(
    q,
    `INSERT INTO events (brain_id, seq, id, kind, item, time, client, mutation,
                         name_op, object, parent, name, link_target, merged_into)
     SELECT $1, u.* FROM unnest($2::int8[], $3::text[], $4::text[], $5::text[], $6::int8[],
                                $7::text[], $8::int8[], $9::text[], $10::text[], $11::text[],
                                $12::text[], $13::text[], $14::text[])
       AS u(seq, id, kind, item, time, client, mutation, name_op, object, parent, name,
            link_target, merged_into)`,
    [brainId, ...cols],
  );
}

/** Inserts change records (validated, none stored yet) at seqs `firstSeq`, …, with their notes. */
export async function insertChanges(
  q: Queryable,
  brainId: string,
  firstSeq: number,
  changes: readonly storage.ChangeInput[],
  mutations?: readonly (number | null)[],
): Promise<void> {
  if (changes.length === 0) return;
  const seqs = changes.map((_, i) => firstSeq + i);
  await query(
    q,
    `INSERT INTO changes (brain_id, seq, id, time, client, message, op, conflict_of, mutation)
     SELECT $1, u.* FROM unnest($2::int8[], $3::text[], $4::int8[], $5::text[],
                                $6::text[], $7::text[], $8::text[], $9::int8[])
       AS u(seq, id, time, client, message, op, conflict_of, mutation)`,
    [
      brainId,
      seqs,
      changes.map((c) => c.id),
      changes.map((c) => c.time),
      changes.map((c) => c.client),
      changes.map((c) => c.message),
      changes.map((c) => c.op),
      changes.map((c) => c.conflictOf ?? null),
      changes.map((_, i) => mutations?.[i] ?? null),
    ],
  );
  await insertChangeNotes(q, brainId, seqs, changes);
}

/** Inserts the `change_notes` rows of change records stored at `seqs`. */
export async function insertChangeNotes(
  q: Queryable,
  brainId: string,
  seqs: readonly number[],
  changes: readonly storage.ChangeInput[],
): Promise<void> {
  const noteSeqs: number[] = [];
  const notes: string[] = [];
  changes.forEach((c, i) => {
    for (const note of storage.normalizeChangeNotes(c.notes)) {
      noteSeqs.push(seqs[i] as number);
      notes.push(note);
    }
  });
  if (notes.length === 0) return;
  await query(
    q,
    `INSERT INTO change_notes (brain_id, change_seq, note)
     SELECT $1, u.* FROM unnest($2::int8[], $3::text[]) AS u(change_seq, note)`,
    [brainId, noteSeqs, notes],
  );
}

/**
 * `storage.EventLog` over Postgres. It leaves out the optional
 * `unsettleNames`: its only caller is the engine's `resetSync`, run by a copy
 * (the web app, a CLI clone) that forgets its sync state to sync with another
 * server. A Postgres store is the server's own log, where accepted entries
 * are the brain's history; the server never resets sync and has no route
 * that reaches `resetSync`, and the engine skips the step when a store has
 * no `unsettleNames`.
 */
export class PgEventLog implements storage.EventLog {
  private readonly db: BrainDb;
  private readonly clock: () => number;
  private readonly changesBy: string | undefined;
  /** `changesBy`: list only change records the server attributed to this client (`auth_client`). */
  constructor(db: BrainDb, clock: () => number, changesBy?: string) {
    this.db = db;
    this.clock = clock;
    this.changesBy = changesBy;
  }

  async append(
    entries: readonly storage.LogInput[],
    options?: storage.AppendOptions,
  ): Promise<storage.AppendResult> {
    const now = options?.now ?? this.clock();
    for (const entry of entries) storage.assertValidLogInput(entry, now);
    const candidates = firstCopies(entries);
    const brainId = this.db.brainId;
    if (candidates.length === 0) return { appended: 0, duplicates: entries.length };
    return this.db.originalAtomic(async (client) => {
      const { event_seq: last } = await lockBrain(client, brainId);
      const known = await existingIds(
        client,
        'events',
        brainId,
        candidates.map((e) => e.id),
      );
      const fresh = candidates.filter((e) => !known.has(e.id));
      if (fresh.length > 0) {
        await insertLogEntries(client, brainId, last + 1, fresh);
        await query(client, `UPDATE brains SET event_seq = $2 WHERE brain_id = $1`, [
          brainId,
          last + fresh.length,
        ]);
      }
      return { appended: fresh.length, duplicates: entries.length - fresh.length };
    });
  }

  async readAfter(cursor: number, options?: { readonly limit?: number }): Promise<LogEntry[]> {
    const { rows } = await this.db.original<EventRow>(
      `SELECT ${COLUMNS} FROM events WHERE brain_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
      [this.db.brainId, Math.max(0, Math.floor(cursor)), sqlLimit(options?.limit)],
    );
    return rows.map(toEntry);
  }

  async names(filter: storage.NamesFilter = {}): Promise<storage.StoredName[]> {
    const bounded = filter.afterMutation !== undefined || filter.throughMutation !== undefined;
    const withPending = filter.pending ?? !bounded;
    const { rows } = await this.db.original<EventRow>(
      `SELECT ${COLUMNS} FROM events
       WHERE brain_id = $1 AND kind = 'name' AND reason IS NULL
         AND ((mutation IS NULL AND $4::bool)
              OR (mutation > coalesce($2::float8, '-Infinity')
                  AND mutation <= coalesce($3::float8, 'Infinity')))
       ORDER BY mutation IS NULL, mutation, seq`,
      [this.db.brainId, filter.afterMutation ?? null, filter.throughMutation ?? null, withPending],
    );
    return rows.map(toName);
  }

  async settleNames(settlements: readonly storage.NameSettlement[]): Promise<storage.SettleResult> {
    storage.assertValidSettlements(settlements);
    if (settlements.length === 0) return { settled: 0, ignored: 0 };
    const brainId = this.db.brainId;
    return this.db.originalAtomic(async (client) => {
      const { rows } = await query<{ id: string; mutation: number | null; reason: string | null }>(
        client,
        `SELECT id, mutation, reason FROM events
         WHERE brain_id = $1 AND kind = 'name' AND id = ANY($2::text[]) FOR UPDATE`,
        [brainId, [...new Set(settlements.map((s) => s.id))]],
      );
      const pending = new Set(
        rows.filter((r) => r.mutation === null && r.reason === null).map((r) => r.id),
      );
      let settled = 0;
      let ignored = 0;
      for (const s of settlements) {
        // Settles once: a second settlement of one id in the batch is ignored.
        if (!pending.delete(s.id)) {
          ignored++;
          continue;
        }
        settled++;
        if (s.state === 'rejected') {
          await query(client, `UPDATE events SET reason = $3 WHERE brain_id = $1 AND id = $2`, [
            brainId,
            s.id,
            s.reason,
          ]);
        } else if (s.record) {
          await query(
            client,
            `UPDATE events SET mutation = $3, item = $4, name_op = $5, object = $6, parent = $7,
               name = $8, link_target = $9, merged_into = $10
             WHERE brain_id = $1 AND id = $2`,
            [brainId, s.id, s.mutation, s.record.id, ...recordColumns(s.record)],
          );
        } else {
          await query(client, `UPDATE events SET mutation = $3 WHERE brain_id = $1 AND id = $2`, [
            brainId,
            s.id,
            s.mutation,
          ]);
        }
      }
      return { settled, ignored };
    });
  }

  async lastSeq(): Promise<number> {
    const { rows } = await this.db.original<{ seq: number | null }>(
      `SELECT max(seq) AS seq FROM events WHERE brain_id = $1`,
      [this.db.brainId],
    );
    return rows[0]?.seq ?? 0;
  }

  async countByKind(): Promise<Record<storage.LogKind, number>> {
    const counts = { name: 0 } as Record<storage.LogKind, number>;
    for (const kind of timescore.EVENT_KINDS) counts[kind] = 0;
    const { rows } = await this.db.original<{ kind: storage.LogKind; n: number }>(
      `SELECT kind, count(*) AS n FROM events WHERE brain_id = $1 GROUP BY kind`,
      [this.db.brainId],
    );
    for (const row of rows) counts[row.kind] = row.n;
    return counts;
  }

  async appendChanges(
    changes: readonly storage.ChangeInput[],
    options?: storage.AppendOptions,
  ): Promise<storage.AppendResult> {
    const now = options?.now ?? this.clock();
    for (const change of changes) storage.assertValidChangeInput(change, now);
    const candidates = firstCopies(changes);
    const brainId = this.db.brainId;
    if (candidates.length === 0) return { appended: 0, duplicates: changes.length };
    return this.db.originalAtomic(async (client) => {
      const { change_seq: last } = await lockBrain(client, brainId);
      const known = await existingIds(
        client,
        'changes',
        brainId,
        candidates.map((c) => c.id),
      );
      const fresh = candidates.filter((c) => !known.has(c.id));
      if (fresh.length > 0) {
        await insertChanges(client, brainId, last + 1, fresh);
        await query(client, `UPDATE brains SET change_seq = $2 WHERE brain_id = $1`, [
          brainId,
          last + fresh.length,
        ]);
      }
      return { appended: fresh.length, duplicates: changes.length - fresh.length };
    });
  }

  async changes(filter: storage.ChangeFilter = {}): Promise<storage.ChangeRecord[]> {
    const params: unknown[] = [this.db.brainId];
    const where: string[] = ['c.brain_id = $1'];
    const param = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (filter.note !== undefined) {
      where.push(
        `EXISTS (SELECT 1 FROM change_notes n
                 WHERE n.brain_id = c.brain_id AND n.change_seq = c.seq AND n.note = ${param(filter.note)})`,
      );
    }
    if (filter.op !== undefined) where.push(`c.op = ${param(filter.op)}`);
    if (filter.since !== undefined) where.push(`c.time >= ${param(filter.since)}`);
    if (filter.until !== undefined) where.push(`c.time < ${param(filter.until)}`);
    if (this.changesBy !== undefined) where.push(`c.auth_client = ${param(this.changesBy)}`);
    const limit = param(sqlLimit(filter.limit));
    const { rows } = await this.db.original<{
      seq: number;
      id: string;
      time: number;
      client: string;
      message: string | null;
      op: string | null;
      conflict_of: string | null;
    }>(
      `SELECT c.seq, c.id, c.time, c.client, c.message, c.op, c.conflict_of FROM changes c
       WHERE ${where.join(' AND ')}
       ORDER BY c.time DESC, c.seq DESC LIMIT ${limit}`,
      params,
    );
    if (rows.length === 0) return [];
    const { rows: noteRows } = await this.db.original<{ change_seq: number; note: string }>(
      `SELECT change_seq, note FROM change_notes WHERE brain_id = $1 AND change_seq = ANY($2::int8[])`,
      [this.db.brainId, rows.map((r) => r.seq)],
    );
    const notesOf = new Map<number, string[]>();
    for (const n of noteRows) {
      let list = notesOf.get(n.change_seq);
      if (!list) notesOf.set(n.change_seq, (list = []));
      list.push(n.note);
    }
    return rows.map((r) => ({
      seq: r.seq,
      id: r.id,
      time: r.time,
      client: r.client,
      message: r.message,
      op: r.op,
      notes: storage.normalizeChangeNotes(notesOf.get(r.seq) ?? []),
      conflictOf: r.conflict_of,
    }));
  }
}

// ---------------------------------------------------------------------------
// The names-revision history

interface RevisionRow {
  revision: number;
  parent: number;
  entry: string;
  record: NameRecord;
}

const toRevision = (r: RevisionRow): storage.NameRevision => ({
  revision: r.revision,
  parent: r.parent,
  entry: r.entry,
  record: r.record,
});

const REVISION_COLUMNS = 'revision, parent, entry, record';

/**
 * `storage.NameStore` over `name_revisions` and `brains.names_head`: original
 * data, always on the pool. `advance` takes the brain row's lock, as an
 * append does, so the head check and the writes are one step. (The server
 * keeps its revision as the mutation number and has no use for it; it is
 * here because every `Stores` has one.)
 */
export class PgNameStore implements storage.NameStore {
  private readonly db: BrainDb;
  constructor(db: BrainDb) {
    this.db = db;
  }

  async head(): Promise<number> {
    const { rows } = await this.db.original<{ names_head: number }>(
      `SELECT names_head FROM brains WHERE brain_id = $1`,
      [this.db.brainId],
    );
    return rows[0]?.names_head ?? 0;
  }

  async get(revision: number): Promise<storage.NameRevision | undefined> {
    if (!Number.isSafeInteger(revision)) return undefined;
    const { rows } = await this.db.original<RevisionRow>(
      `SELECT ${REVISION_COLUMNS} FROM name_revisions WHERE brain_id = $1 AND revision = $2`,
      [this.db.brainId, revision],
    );
    return rows[0] ? toRevision(rows[0]) : undefined;
  }

  async chain(revision?: number): Promise<storage.NameRevision[]> {
    const at = revision ?? (await this.head());
    if (at === 0) return [];
    if (!Number.isSafeInteger(at)) throw new RangeError(`names revision ${at} is not stored`);
    // One range scan, then the parent links walked here. (A recursive query
    // walking them in Postgres took seconds on a brain with 5,000 revisions
    // whenever the planner chose a scan per step.)
    const { rows } = await this.db.original<RevisionRow>(
      `SELECT ${REVISION_COLUMNS} FROM name_revisions
       WHERE brain_id = $1 AND revision <= $2::float8 ORDER BY revision`,
      [this.db.brainId, at],
    );
    const byRevision = new Map(rows.map((r) => [Number(r.revision), r]));
    const out: RevisionRow[] = [];
    for (let r = byRevision.get(at); r;) {
      out.push(r);
      const parent = Number(r.parent);
      if (parent === 0) break;
      const next = byRevision.get(parent);
      if (!next) throw new RangeError(`names revision ${parent} is not stored`);
      r = next;
    }
    if (out.length === 0) throw new RangeError(`names revision ${at} is not stored`);
    return out.reverse().map(toRevision);
  }

  async revisionsAfter(after: number): Promise<storage.NameRevision[]> {
    const { rows } = await this.db.original<RevisionRow>(
      `SELECT ${REVISION_COLUMNS} FROM name_revisions
       WHERE brain_id = $1 AND revision > $2::float8 ORDER BY revision`,
      [this.db.brainId, after],
    );
    return rows.map(toRevision);
  }

  async advance(update: storage.NameAdvance): Promise<void> {
    const brainId = this.db.brainId;
    await this.db.originalAtomic(async (client) => {
      const { names_head: head } = await lockBrain(client, brainId);
      if (head !== update.fromHead) throw new storage.NamesConflictError(update.fromHead, head);
      // The stored revisions the update refers to, and the highest stored.
      const referred = [...(update.revisions ?? []).map((r) => r.parent), update.head].filter(
        (r) => Number.isSafeInteger(r) && r > 0,
      );
      const { rows } = await query<{ revision: number }>(
        client,
        `SELECT revision FROM name_revisions WHERE brain_id = $1 AND revision = ANY($2::int8[])`,
        [brainId, referred],
      );
      const { rows: top } = await query<{ highest: number | null }>(
        client,
        `SELECT max(revision) AS highest FROM name_revisions WHERE brain_id = $1`,
        [brainId],
      );
      const stored = new Set(rows.map((r) => r.revision));
      storage.assertValidNameAdvance(update, top[0]?.highest ?? 0, (r) => stored.has(r));
      if (update.revisions.length > 0) {
        await query(
          client,
          `INSERT INTO name_revisions (brain_id, ${REVISION_COLUMNS})
           SELECT $1, u.* FROM unnest($2::int8[], $3::int8[], $4::text[], $5::jsonb[])
             AS u(revision, parent, entry, record)`,
          [
            brainId,
            update.revisions.map((r) => r.revision),
            update.revisions.map((r) => r.parent),
            update.revisions.map((r) => r.entry),
            update.revisions.map((r) => JSON.stringify(r.record)),
          ],
        );
      }
      await query(client, `UPDATE brains SET names_head = $2 WHERE brain_id = $1`, [
        brainId,
        update.head,
      ]);
    });
  }
}

// ---------------------------------------------------------------------------
// Meta

/** A per-brain key-value table as a `MetaStore`: durable (`brain_meta`) or derived (`index_meta`). */
export class PgMeta implements storage.MetaStore {
  private readonly db: BrainDb;
  private readonly table: 'brain_meta' | 'index_meta';
  constructor(db: BrainDb, table: 'brain_meta' | 'index_meta') {
    this.db = db;
    this.table = table;
  }

  private run<R extends Record<string, unknown>>(text: string, values: unknown[]) {
    return this.table === 'brain_meta'
      ? this.db.original<R>(text, values)
      : this.db.derived<R>(text, values);
  }

  async get(key: string): Promise<string | undefined> {
    const { rows } = await this.run<{ value: string }>(
      `SELECT value FROM ${this.table} WHERE brain_id = $1 AND key = $2`,
      [this.db.brainId, key],
    );
    return rows[0]?.value;
  }

  async set(key: string, value: string): Promise<void> {
    if (typeof value !== 'string') throw new TypeError('meta values must be strings');
    await this.run(
      `INSERT INTO ${this.table} (brain_id, key, value) VALUES ($1, $2, $3)
       ON CONFLICT (brain_id, key) DO UPDATE SET value = excluded.value`,
      [this.db.brainId, key, value],
    );
  }

  async delete(key: string): Promise<void> {
    await this.run(`DELETE FROM ${this.table} WHERE brain_id = $1 AND key = $2`, [
      this.db.brainId,
      key,
    ]);
  }
}
