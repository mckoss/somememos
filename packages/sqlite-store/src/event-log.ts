// The event log (events and name entries), change records, the
// names-revision history and durable meta over `events.sqlite`.
// Synchronous: every method returns its value directly (the interfaces allow
// promises, so callers always `await`).

import { storage, type names, type timescore } from '@somememos/core';
import { atomic, type Db } from './db.js';
import type { SqlParams } from './driver.js';

type LogEntry = storage.LogEntry;
type NameRecord = names.NameRecord;

/** The name-record columns, as stored in `events` and `name_revisions`. */
interface RecordColumns {
  op: string | null;
  item: string;
  object: string | null;
  parent: string | null;
  name: string | null;
  target: string | null;
  into_id: string | null;
}

interface LogRow extends RecordColumns {
  seq: number;
  id: string;
  kind: string;
  time: number;
  client: string;
  state: string | null;
  mutation: number | null;
  reason: string | null;
}

/** A name record's columns (for binding). */
export function recordParams(record: NameRecord): {
  op: string;
  item: string;
  object: string;
  parent: string | null;
  name: string | null;
  target: string | null;
  into_id: string | null;
} {
  return {
    op: record.op,
    item: record.id,
    object: record.object,
    parent: record.parent,
    name: record.name,
    target: record.target ?? null,
    into_id: record.into ?? null,
  };
}

/** The name record stored in a row's columns. */
export function recordOf(row: RecordColumns): NameRecord {
  const record: NameRecord = {
    op: row.op as NameRecord['op'],
    id: row.item,
    object: row.object as NameRecord['object'],
    parent: row.parent,
    name: row.name,
  };
  if (row.target !== null) record.target = row.target;
  if (row.into_id !== null) record.into = row.into_id;
  return record;
}

function toEntry(row: LogRow): LogEntry {
  if (row.kind === 'name') {
    return {
      seq: row.seq,
      id: row.id,
      kind: 'name',
      record: recordOf(row),
      time: row.time,
      client: row.client,
      state: row.state as storage.NameState,
      mutation: row.mutation,
      reason: row.reason as storage.RejectReason | null,
    };
  }
  return {
    seq: row.seq,
    id: row.id,
    kind: row.kind as timescore.EventKind,
    item: row.item,
    time: row.time,
    client: row.client,
  };
}

const COLUMNS =
  'seq, id, kind, item, time, client, op, object, parent, name, target, into_id, state, mutation, reason';

/** Inserts one log entry (no validation, no dedup check beyond the unique id). Returns rows changed. */
export function insertLogEntry(db: Db, entry: storage.LogInput, seq?: number): number {
  const base = {
    seq: seq ?? null,
    id: entry.id,
    kind: entry.kind,
    time: entry.time,
    client: entry.client,
  };
  let params: SqlParams;
  if (entry.kind === 'name') {
    const mutation = entry.mutation ?? null;
    params = {
      ...base,
      ...recordParams(entry.record),
      state: mutation === null ? 'pending' : 'accepted',
      mutation,
    };
  } else {
    params = {
      ...base,
      item: entry.item,
      op: null,
      object: null,
      parent: null,
      name: null,
      target: null,
      into_id: null,
      state: null,
      mutation: null,
    };
  }
  return db.run(
    `INSERT INTO events (seq, id, kind, item, time, client, op, object, parent, name, target, into_id, state, mutation)
     VALUES (:seq, :id, :kind, :item, :time, :client, :op, :object, :parent, :name, :target, :into_id, :state, :mutation)
     ON CONFLICT (id) DO NOTHING`,
    params,
  ).changes;
}

/** Inserts one change record (already validated). Returns false when its id was stored. */
export function insertChange(db: Db, c: storage.ChangeInput, seq?: number): boolean {
  const result = db.run(
    `INSERT INTO changes (seq, id, time, client, message, op, conflict_of)
     VALUES (:seq, :id, :time, :client, :message, :op, :conflict_of)
     ON CONFLICT (id) DO NOTHING`,
    {
      seq: seq ?? null,
      id: c.id,
      time: c.time,
      client: c.client,
      message: c.message,
      op: c.op,
      conflict_of: c.conflictOf ?? null,
    },
  );
  if (result.changes === 0) return false;
  const changeSeq = seq ?? result.lastInsertRowid;
  for (const note of storage.normalizeChangeNotes(c.notes)) {
    db.run(`INSERT INTO change_notes (change_seq, note) VALUES (:seq, :note)`, {
      seq: changeSeq,
      note,
    });
  }
  return true;
}

export class SqliteEventLog implements storage.EventLog {
  private readonly db: Db;
  private readonly clock: () => number;
  constructor(db: Db, clock: () => number) {
    this.db = db;
    this.clock = clock;
  }

  append(
    entries: readonly storage.LogInput[],
    options?: storage.AppendOptions,
  ): storage.AppendResult {
    const now = options?.now ?? this.clock();
    for (const entry of entries) storage.assertValidLogInput(entry, now);
    return atomic(this.db, () => {
      let appended = 0;
      for (const e of entries) appended += insertLogEntry(this.db, e);
      return { appended, duplicates: entries.length - appended };
    });
  }

  readAfter(cursor: number, options?: { readonly limit?: number }): LogEntry[] {
    const limit = options?.limit === undefined ? -1 : Math.max(0, Math.floor(options.limit));
    return this.db
      .all<LogRow>(`SELECT ${COLUMNS} FROM events WHERE seq > :cursor ORDER BY seq LIMIT :limit`, {
        cursor: Math.floor(cursor),
        limit,
      })
      .map(toEntry);
  }

  names(filter: storage.NamesFilter = {}): storage.StoredName[] {
    const bounded = filter.afterMutation !== undefined || filter.throughMutation !== undefined;
    const withPending = filter.pending ?? !bounded;
    const where = [`kind = 'name'`, `state = 'accepted'`];
    const params: Record<string, number> = {};
    // Bounds compared in JavaScript terms: an infinite or fractional bound works as in memory.
    if (filter.afterMutation !== undefined) {
      if (Number.isNaN(filter.afterMutation)) where.push('0');
      else if (filter.afterMutation !== -Infinity) {
        where.push('mutation > :after');
        params.after = Math.min(filter.afterMutation, Number.MAX_SAFE_INTEGER);
      }
    }
    if (filter.throughMutation !== undefined) {
      if (Number.isNaN(filter.throughMutation)) where.push('0');
      else if (filter.throughMutation !== Infinity) {
        where.push('mutation <= :through');
        params.through = Math.max(filter.throughMutation, -Number.MAX_SAFE_INTEGER);
      }
    }
    const accepted = this.db.all<LogRow>(
      `SELECT ${COLUMNS} FROM events WHERE ${where.join(' AND ')} ORDER BY mutation, seq`,
      params,
    );
    const pending = withPending
      ? this.db.all<LogRow>(
          `SELECT ${COLUMNS} FROM events WHERE kind = 'name' AND state = 'pending' ORDER BY seq`,
        )
      : [];
    return [...accepted, ...pending].map(toEntry) as storage.StoredName[];
  }

  settleNames(settlements: readonly storage.NameSettlement[]): storage.SettleResult {
    storage.assertValidSettlements(settlements);
    return atomic(this.db, () => {
      let settled = 0;
      for (const s of settlements) {
        let changes: number;
        if (s.state === 'accepted') {
          changes = s.record
            ? this.db.run(
                `UPDATE events SET state = 'accepted', mutation = :mutation, op = :op, item = :item,
                   object = :object, parent = :parent, name = :name, target = :target, into_id = :into_id
                 WHERE id = :id AND kind = 'name' AND state = 'pending'`,
                { id: s.id, mutation: s.mutation, ...recordParams(s.record) },
              ).changes
            : this.db.run(
                `UPDATE events SET state = 'accepted', mutation = :mutation
                 WHERE id = :id AND kind = 'name' AND state = 'pending'`,
                { id: s.id, mutation: s.mutation },
              ).changes;
        } else {
          changes = this.db.run(
            `UPDATE events SET state = 'rejected', reason = :reason
             WHERE id = :id AND kind = 'name' AND state = 'pending'`,
            { id: s.id, reason: s.reason },
          ).changes;
        }
        settled += changes;
      }
      return { settled, ignored: settlements.length - settled };
    });
  }

  unsettleNames(): number {
    return atomic(
      this.db,
      () =>
        this.db.run(
          `UPDATE events SET state = 'pending', mutation = NULL
           WHERE kind = 'name' AND state = 'accepted'`,
        ).changes,
    );
  }

  lastSeq(): number {
    return this.db.get<{ seq: number | null }>(`SELECT max(seq) AS seq FROM events`)?.seq ?? 0;
  }

  countByKind(): Record<storage.LogKind, number> {
    const counts: Record<storage.LogKind, number> = { read: 0, edit: 0, mention: 0, name: 0 };
    for (const row of this.db.all<{ kind: storage.LogKind; n: number }>(
      `SELECT kind, count(*) AS n FROM events GROUP BY kind`,
    )) {
      counts[row.kind] = row.n;
    }
    return counts;
  }

  appendChanges(
    changes: readonly storage.ChangeInput[],
    options?: storage.AppendOptions,
  ): storage.AppendResult {
    const now = options?.now ?? this.clock();
    for (const change of changes) storage.assertValidChangeInput(change, now);
    return atomic(this.db, () => {
      let appended = 0;
      for (const c of changes) if (insertChange(this.db, c)) appended++;
      return { appended, duplicates: changes.length - appended };
    });
  }

  changes(filter: storage.ChangeFilter = {}): storage.ChangeRecord[] {
    const where: string[] = [];
    const params: Record<string, string | number> = {};
    if (filter.note !== undefined) {
      where.push(
        `EXISTS (SELECT 1 FROM change_notes n WHERE n.change_seq = c.seq AND n.note = :note)`,
      );
      params.note = filter.note;
    }
    if (filter.op !== undefined) {
      where.push(`c.op = :op`);
      params.op = filter.op;
    }
    if (filter.since !== undefined) {
      where.push(`c.time >= :since`);
      params.since = filter.since;
    }
    if (filter.until !== undefined) {
      where.push(`c.time < :until`);
      params.until = filter.until;
    }
    params.limit = filter.limit === undefined ? -1 : Math.max(0, Math.floor(filter.limit));
    const rows = this.db.all<{
      seq: number;
      id: string;
      time: number;
      client: string;
      message: string | null;
      op: string | null;
      conflict_of: string | null;
    }>(
      `SELECT c.seq, c.id, c.time, c.client, c.message, c.op, c.conflict_of FROM changes c
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY c.time DESC, c.seq DESC LIMIT :limit`,
      params,
    );
    const notesOf = this.db.prepare(`SELECT note FROM change_notes WHERE change_seq = :seq`);
    return rows.map((r) => ({
      seq: r.seq,
      id: r.id,
      time: r.time,
      client: r.client,
      message: r.message,
      op: r.op,
      notes: storage.normalizeChangeNotes(
        notesOf.all<{ note: string }>({ seq: r.seq }).map((n) => n.note),
      ),
      conflictOf: r.conflict_of,
    }));
  }
}

// ---------------------------------------------------------------------------
// The names-revision history

/** Internal key in the events file's `meta` table. */
export const META_NAMES_HEAD = 'names_head';

interface RevisionRow extends RecordColumns {
  revision: number;
  parent_revision: number;
  entry: string;
}

const REVISION_COLUMNS =
  'revision, parent_revision, entry, op, item, object, parent, name, target, into_id';

function toRevision(row: RevisionRow): storage.NameRevision {
  return {
    revision: row.revision,
    parent: row.parent_revision,
    entry: row.entry,
    record: recordOf(row),
  };
}

export class SqliteNameStore implements storage.NameStore {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  head(): number {
    const value = this.db.get<{ value: string }>(`SELECT value FROM meta WHERE key = :key`, {
      key: META_NAMES_HEAD,
    })?.value;
    return value === undefined ? 0 : Number(value);
  }

  get(revision: number): storage.NameRevision | undefined {
    if (!Number.isSafeInteger(revision)) return undefined;
    const row = this.db.get<RevisionRow>(
      `SELECT ${REVISION_COLUMNS} FROM name_revisions WHERE revision = :revision`,
      { revision },
    );
    return row ? toRevision(row) : undefined;
  }

  chain(revision?: number): storage.NameRevision[] {
    const out: storage.NameRevision[] = [];
    let at = revision ?? this.head();
    while (at !== 0) {
      const r = this.get(at);
      if (!r) throw new RangeError(`names revision ${at} is not stored`);
      out.push(r);
      at = r.parent;
    }
    return out.reverse();
  }

  revisionsAfter(after: number): storage.NameRevision[] {
    if (Number.isNaN(after)) return [];
    const bound = Math.min(Math.max(after, -Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
    return this.db
      .all<RevisionRow>(
        `SELECT ${REVISION_COLUMNS} FROM name_revisions WHERE revision > :after ORDER BY revision`,
        { after: bound },
      )
      .map(toRevision);
  }

  advance(update: storage.NameAdvance): void {
    atomic(this.db, () => {
      const head = this.head();
      if (head !== update.fromHead) throw new storage.NamesConflictError(update.fromHead, head);
      const highest =
        this.db.get<{ r: number | null }>(`SELECT max(revision) AS r FROM name_revisions`)?.r ?? 0;
      const exists = this.db.prepare(`SELECT 1 AS x FROM name_revisions WHERE revision = :r`);
      storage.assertValidNameAdvance(
        update,
        highest,
        (r) => Number.isSafeInteger(r) && exists.get({ r }) !== undefined,
      );
      const insert = this.db.prepare(
        `INSERT INTO name_revisions (${REVISION_COLUMNS})
         VALUES (:revision, :parent_revision, :entry, :op, :item, :object, :parent, :name, :target, :into_id)`,
      );
      for (const r of update.revisions) {
        insert.run({
          revision: r.revision,
          parent_revision: r.parent,
          entry: r.entry,
          ...recordParams(r.record),
        });
      }
      this.db.run(
        `INSERT INTO meta (key, value) VALUES (:key, :value)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        { key: META_NAMES_HEAD, value: String(update.head) },
      );
    });
  }
}

// ---------------------------------------------------------------------------
// Meta

/** A `user_meta` table as a `MetaStore`. */
export class SqliteMeta implements storage.MetaStore {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  get(key: string): string | undefined {
    return this.db.get<{ value: string }>(`SELECT value FROM user_meta WHERE key = :key`, { key })
      ?.value;
  }

  set(key: string, value: string): void {
    if (typeof value !== 'string') throw new TypeError('meta values must be strings');
    this.db.run(
      `INSERT INTO user_meta (key, value) VALUES (:key, :value)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      { key, value },
    );
  }

  delete(key: string): void {
    this.db.run(`DELETE FROM user_meta WHERE key = :key`, { key });
  }
}
