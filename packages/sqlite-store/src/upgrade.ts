// Opening the original-data database: creating a new one, checking a
// version 2 one, and converting a version 1 one in place (PLAN.md section 4,
// "Migration" and "Upgrading").
//
// The conversion runs in the same transaction as the version check, under
// the write lock (`BEGIN IMMEDIATE`), so it is crash-safe and idempotent: the
// schema version becomes 2 in the transaction that writes the version 2
// tables, so a half-converted file is never seen, a crash leaves version 1,
// and a second process that waited for the lock finds version 2 and does
// nothing. Core's `convertV1` does the work; it is pure and synchronous.
//
// What happens to the version 1 data:
//
// - The version 1 tables are kept as a backup, renamed `v1_events`,
//   `v1_changes`, `v1_change_paths` and `v1_content` (their indexes are
//   dropped). Nothing reads them again.
// - Every version 1 event is stored again with its seq, its id and its time,
//   its item mapped to a note id. Rename records become name entries (pending,
//   client `migration-v1`), appended after the highest version 1 seq.
// - Change records keep their seqs, with notes by id and `conflictOf`.
// - A `content` table (the web app's text) becomes the version 2 table keyed
//   by note id, holding the stored form `convertV1` produced. Rows with no
//   note (not markdown, or not among the paths the host gave) are left only
//   in `v1_content` and listed in `contentLeftOut`.
// - `user_meta` is left as it was: its keys and values belong to the hosts,
//   which map any paths in them through `ids` (kept in the conversion record).
// - The derived database is emptied, to be rebuilt from the converted log.
//
// The conversion record (`SqliteV1Conversion`) is returned to the host that
// opened the stores and kept in the file's internal meta, so a host that
// crashed before acting on it (moving the files in `report.renamed`) finds it
// again with `SqliteStores.storedV1Conversion()`.

import { markdown, storage } from '@somememos/core';
import type { Db } from './db.js';
import { insertChange, insertLogEntry } from './event-log.js';
import {
  CONTENT_SCHEMA,
  EVENTS_DATA_SCHEMA,
  EVENTS_SCHEMA_VERSION,
  createEventsSchema,
  eventsVersionOf,
  schemaVersion,
  setSchemaVersion,
  unknownEventsVersion,
  userTables,
} from './schema.js';

/** What the host knows that a version 1 file does not: the brain's current notes. */
export interface V1UpgradeInput {
  /**
   * Every note path the brain holds now (brain-relative, ending in `.md`):
   * the CLI's working folder. Default: the paths in the file's `content`
   * table (the web app). Required when the file has no `content` table.
   */
  readonly paths?: readonly string[];
  /**
   * Visible text of current notes by path, converted to the stored form for
   * the `content` table. Default: the `content` table's text. A host without
   * a `content` table (the CLI) need not pass any: its files stay visible text.
   */
  readonly texts?: ReadonlyMap<string, string>;
  /** Modification times by path, to date a note with no other history. Default: the `content` table's. */
  readonly mtimes?: ReadonlyMap<string, number>;
  /** Links to keep as typed when converting texts (`storage.ConvertV1Input.keepTarget`). */
  readonly keepTarget?: (target: string, sourcePath: string) => boolean;
}

/** The input, or a function that gathers it (called only when a version 1 file is found). */
export type V1UpgradeSource = V1UpgradeInput | (() => V1UpgradeInput);

/** What a version 1 conversion did. JSON-serializable. */
export interface SqliteV1Conversion {
  /** When it ran, Unix seconds (the time of the name entries it made). */
  readonly convertedAt: number;
  readonly report: storage.ConvertV1Report;
  /** Each current path → its note id. Use it to map paths in host meta. */
  readonly ids: Readonly<Record<string, storage.NoteId>>;
  /** Each current path → its path now (different only for `report.renamed`). */
  readonly placedAt: Readonly<Record<string, string>>;
  /** `content` rows not converted (kept only in `v1_content`), by version 1 path. */
  readonly contentLeftOut: readonly string[];
}

/** Internal key in the events file's `meta` table. */
export const META_V1_CONVERSION = 'v1_conversion';

export interface OpenEventsOptions {
  /** The conversion time, Unix seconds. */
  readonly now: () => number;
  readonly v1?: V1UpgradeSource;
  /** Version 1 display names of dangling keys, read from the old index if it is still there. */
  readonly danglingNames?: () => ReadonlyMap<string, string>;
}

/**
 * Creates the event log's tables in a new file, checks a version 2 one, or
 * converts a version 1 one in place (see the top of this file). Returns the
 * conversion record when this call converted, else null. Throws
 * `MigrationRequiredError`, changing nothing, for a file with an unknown
 * schema version, one that is not a somememos event log, or a version 1 file
 * the conversion cannot handle.
 */
export function openEventsSchema(db: Db, options: OpenEventsOptions): SqliteV1Conversion | null {
  return db.transaction(() => {
    const version = eventsVersionOf(db);
    if (version === null) {
      createEventsSchema(db);
      return null;
    }
    if (version === EVENTS_SCHEMA_VERSION) return null;
    if (version !== 1) throw unknownEventsVersion(db, version);
    return convertFromV1(db, options);
  });
}

/** The conversion record kept in the file, if it was converted from version 1. */
export function readV1Conversion(db: Db): SqliteV1Conversion | undefined {
  const json = db.get<{ value: string }>(`SELECT value FROM meta WHERE key = :key`, {
    key: META_V1_CONVERSION,
  })?.value;
  return json === undefined ? undefined : (JSON.parse(json) as SqliteV1Conversion);
}

/** The display names of dangling keys in a version 1 era index file (schema 2), or an empty map. */
export function readV1DanglingNames(db: Db): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const tables = userTables(db);
    if (!tables.includes('meta') || !tables.includes('links') || schemaVersion(db) !== '2') {
      return out;
    }
    for (const row of db.all<{ target: string; display: string }>(
      `SELECT target, display FROM links WHERE dangling = 1 AND display IS NOT NULL ORDER BY source`,
    )) {
      if (!out.has(row.target)) out.set(row.target, row.display);
    }
  } catch {
    // Derived data: when it cannot be read, the conversion uses the keys.
  }
  return out;
}

interface V1EventRow {
  seq: number;
  id: string;
  kind: string;
  item: string;
  time: number;
  client: string;
  target: string | null;
}

interface V1ChangeRow {
  seq: number;
  id: string;
  time: number;
  client: string;
  message: string | null;
  op: string | null;
}

interface V1ContentRow {
  path: string;
  text: string;
  mtime: number;
}

const V1_TABLES = ['events', 'changes', 'change_paths', 'content'];
const V1_INDEXES = ['events_kind_seq', 'changes_time', 'changes_op', 'change_paths_path'];

function migrationError(db: Db, why: string, cause?: unknown): Error {
  return new storage.MigrationRequiredError(
    `${db.location} has event log schema version 1 and could not be converted to version ${EVENTS_SCHEMA_VERSION}: ${why}. Nothing was changed.`,
    cause === undefined ? undefined : { cause },
  );
}

/** Converts a version 1 file; runs inside `openEventsSchema`'s transaction. */
function convertFromV1(db: Db, options: OpenEventsOptions): SqliteV1Conversion {
  const tables = userTables(db);
  for (const t of ['events', 'changes', 'change_paths']) {
    if (!tables.includes(t)) throw migrationError(db, `the table ${t} is missing`);
  }
  for (const t of V1_TABLES) {
    if (tables.includes(`v1_${t}`)) throw migrationError(db, `a table v1_${t} already exists`);
  }
  const hasContent = tables.includes('content');

  // -- Read the version 1 data
  const logRows = db.all<V1EventRow>(
    `SELECT seq, id, kind, item, time, client, target FROM events ORDER BY seq`,
  );
  const log: storage.V1LogEntry[] = logRows.map((r) => ({
    id: r.id,
    kind: r.kind as storage.V1LogEntry['kind'],
    item: r.item,
    ...(r.target === null ? {} : { to: r.target }),
    time: r.time,
    client: r.client,
  }));
  const pathsOf = db.prepare(`SELECT path FROM change_paths WHERE change_seq = :seq ORDER BY path`);
  const changeRows = db.all<V1ChangeRow>(
    `SELECT seq, id, time, client, message, op FROM changes ORDER BY seq`,
  );
  const changes: storage.V1Change[] = changeRows.map((r) => ({
    id: r.id,
    time: r.time,
    client: r.client,
    message: r.message,
    op: r.op,
    paths: pathsOf.all<{ path: string }>({ seq: r.seq }).map((p) => p.path),
  }));
  const content = hasContent
    ? db.all<V1ContentRow>(`SELECT path, text, mtime FROM content ORDER BY path`)
    : [];

  // -- What the host knows
  const source = options.v1;
  const input: V1UpgradeInput = (typeof source === 'function' ? source() : source) ?? {};
  let paths: readonly string[];
  if (input.paths) paths = input.paths;
  else if (hasContent) paths = content.map((c) => c.path).filter(markdown.isMarkdownPath);
  else {
    throw migrationError(
      db,
      "converting it needs the brain's current note paths (pass `v1: { paths }` when opening the stores)",
    );
  }
  const wanted = new Set(paths);
  const texts =
    input.texts ??
    new Map(content.filter((c) => wanted.has(c.path)).map((c) => [c.path, c.text] as const));
  const mtimes =
    input.mtimes ??
    new Map(content.filter((c) => wanted.has(c.path)).map((c) => [c.path, c.mtime] as const));

  // -- Convert
  const now = options.now();
  let result: storage.ConvertV1Result;
  try {
    result = storage.convertV1({
      log,
      changes,
      paths,
      texts,
      mtimes,
      now,
      danglingNames: options.danglingNames?.() ?? new Map(),
      ...(input.keepTarget ? { keepTarget: input.keepTarget } : {}),
    });
    // Stored as given; checked as any append is (dates were checked when first stored).
    const anyTime = Number.MAX_SAFE_INTEGER;
    for (const e of result.events) storage.assertValidLogInput(e, anyTime);
    for (const n of result.names) storage.assertValidLogInput(n, anyTime);
    for (const c of result.changes) storage.assertValidChangeInput(c, anyTime);
  } catch (error) {
    throw migrationError(db, error instanceof Error ? error.message : String(error), error);
  }

  // -- Keep the version 1 tables as a backup, and create the version 2 ones
  for (const index of V1_INDEXES) db.exec(`DROP INDEX IF EXISTS ${index}`);
  for (const t of V1_TABLES) {
    if (tables.includes(t)) db.exec(`ALTER TABLE ${t} RENAME TO v1_${t}`);
  }
  db.exec(EVENTS_DATA_SCHEMA);

  // -- Write the converted data
  const seqOf = new Map(logRows.map((r) => [r.id, r.seq] as const));
  for (const e of result.events) insertLogEntry(db, e, seqOf.get(e.id));
  let seq = logRows.reduce((max, r) => Math.max(max, r.seq), 0);
  for (const n of result.names) if (insertLogEntry(db, n, seq + 1) > 0) seq++;
  const changeSeqOf = new Map(changeRows.map((r) => [r.id, r.seq] as const));
  for (const c of result.changes) insertChange(db, c, changeSeqOf.get(c.id));

  const contentLeftOut: string[] = [];
  if (hasContent) {
    db.exec(CONTENT_SCHEMA);
    const insert = db.prepare(
      `INSERT INTO content (id, text, size, mtime, hash) VALUES (:id, :text, :size, :mtime, NULL)`,
    );
    const converted = new Set<string>();
    for (const path of [...wanted].sort(storage.compareStrings)) {
      const id: storage.NoteId | undefined = result.ids[path];
      const stored = id === undefined ? undefined : result.stored[id];
      if (id === undefined || stored === undefined) continue;
      insert.run({
        id,
        text: stored,
        size: storage.utf8Length(stored),
        mtime: mtimes.get(path) ?? now,
      });
      converted.add(path);
    }
    for (const c of content) if (!converted.has(c.path)) contentLeftOut.push(c.path);
  }

  const record: SqliteV1Conversion = {
    convertedAt: now,
    report: result.report,
    ids: result.ids,
    placedAt: result.placedAt,
    contentLeftOut,
  };
  db.run(
    `INSERT INTO meta (key, value) VALUES (:key, :value)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    { key: META_V1_CONVERSION, value: JSON.stringify(record) },
  );
  setSchemaVersion(db, EVENTS_SCHEMA_VERSION);
  return record;
}

/**
 * Ensures the `content` table in an original-data database (creating the
 * event log's tables if the file is new). Throws `MigrationRequiredError`
 * for a version 1 file: open the stores (`createSqliteStores`) first, which
 * converts it.
 */
export function ensureContentSchema(db: Db): void {
  db.transaction(() => {
    const version = eventsVersionOf(db);
    if (version === null) createEventsSchema(db);
    else if (version === 1) {
      throw new storage.MigrationRequiredError(
        `${db.location} has event log schema version 1: open the stores first, which converts it. Nothing was changed.`,
      );
    } else if (version !== EVENTS_SCHEMA_VERSION) throw unknownEventsVersion(db, version);
    db.exec(CONTENT_SCHEMA);
  });
}
